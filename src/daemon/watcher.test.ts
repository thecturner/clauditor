import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, chmodSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawn } from 'node:child_process'
import { SessionWatcher } from './watcher.js'
import { SessionStore } from './store.js'

function assistantLine(i: number): string {
  return JSON.stringify({
    type: 'assistant',
    uuid: `a${i}`,
    parentUuid: null,
    sessionId: 's1',
    timestamp: `2025-01-01T00:00:0${i}Z`,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text: 'x'.repeat(1000) }],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 1000,
      },
    },
  }) + '\n'
}

describe('SessionWatcher', () => {
  let projectsDir: string
  let filePath: string

  beforeEach(() => {
    projectsDir = mkdtempSync(join(tmpdir(), 'clauditor-watcher-'))
    mkdirSync(join(projectsDir, 'proj'))
    filePath = join(projectsDir, 'proj', 'session-1.jsonl')
    writeFileSync(filePath, assistantLine(1) + assistantLine(2))
  })

  afterEach(() => {
    rmSync(projectsDir, { recursive: true, force: true })
  })

  it('scanAll fills the store without keeping raw records in memory', async () => {
    const store = new SessionStore()
    const watcher = new SessionWatcher(store, { projectsDir })

    await watcher.scanAll()

    expect(store.getAll()).toHaveLength(1)
    expect(store.getAll()[0].turns).toHaveLength(2)
    // Raw records are only needed for incremental reads while watching.
    // Holding them for a one-shot scan exhausts the heap on large histories (#148).
    expect((watcher as any).fileRecords.size).toBe(0)
  })

  it('keeps records while watching so appended lines are read incrementally', async () => {
    const store = new SessionStore()
    const watcher = new SessionWatcher(store, { projectsDir })

    await watcher.start()
    try {
      expect((watcher as any).fileRecords.size).toBe(1)

      appendFileSync(filePath, assistantLine(3))
      await (watcher as any).processFileIncremental(filePath)

      expect(store.getAll()[0].turns).toHaveLength(3)
    } finally {
      await watcher.stop()
    }
  })

  it('reads each appended line once across several passes', async () => {
    const store = new SessionStore()
    const watcher = new SessionWatcher(store, { projectsDir })
    await watcher.start()
    try {
      for (const i of [3, 4]) {
        appendFileSync(filePath, assistantLine(i))
        await (watcher as any).processFileIncremental(filePath)
      }
      expect(store.getAll()[0].turns).toHaveLength(4)
    } finally {
      await watcher.stop()
    }
  })

  it('reads the whole file again when an incremental read fails', async () => {
    const store = new SessionStore()
    const watcher = new SessionWatcher(store, { projectsDir })
    await watcher.start()
    try {
      ;(watcher as any).fileOffsets.set(filePath, -1e15) // too large a buffer to allocate
      appendFileSync(filePath, assistantLine(3))
      await (watcher as any).processFileIncremental(filePath)
      expect(store.getAll()[0].turns).toHaveLength(3)
    } finally {
      await watcher.stop()
    }
  })

  it.skipIf(process.platform === 'win32')('skips a named pipe in place of a transcript', async () => {
    const pipe = join(projectsDir, 'proj', 'pipe.jsonl')
    execFileSync('mkfifo', [pipe])
    const writer = spawn('sh', ['-c', 'sleep 2; printf %s "$1" > "$0"', pipe, assistantLine(1)])
    const store = new SessionStore()
    const started = Date.now()
    try {
      await new SessionWatcher(store, { projectsDir }).scanAll()
      expect(Date.now() - started).toBeLessThan(1500) // it did not wait for the writer
      expect(store.getAll()).toHaveLength(1)
    } finally {
      writer.kill()
    }
  })

  it('reads a rewritten, shorter transcript again', async () => {
    const store = new SessionStore()
    const watcher = new SessionWatcher(store, { projectsDir })
    await watcher.start()
    try {
      writeFileSync(filePath, assistantLine(5))
      await (watcher as any).processFileIncremental(filePath)
      expect(store.getAll()[0].turns).toHaveLength(1)
    } finally {
      await watcher.stop()
    }
  })

  it('has the store filled by the time scanFiles resolves', async () => {
    const store = new SessionStore()
    const watcher = new SessionWatcher(store, { projectsDir })

    await watcher.scanFiles([filePath])

    expect(store.getAll()[0].turns).toHaveLength(2)
  })

  it('reads a line that was half written on the previous pass', async () => {
    const store = new SessionStore()
    const watcher = new SessionWatcher(store, { projectsDir })
    const line = assistantLine(3)
    appendFileSync(filePath, line.slice(0, 50))

    await watcher.start()
    try {
      // A full re-parse would hide a lost line, so count the records kept
      const records = () => (watcher as any).fileRecords.values().next().value
      expect(records()).toHaveLength(2)
      appendFileSync(filePath, line.slice(50, 80))
      await (watcher as any).processFileIncremental(filePath)
      expect(records()).toHaveLength(2)
      appendFileSync(filePath, line.slice(80))
      await (watcher as any).processFileIncremental(filePath)
      expect(records()).toHaveLength(3)
    } finally {
      await watcher.stop()
    }
  })

  it('does not count a complete last line twice when its newline arrives', async () => {
    const store = new SessionStore()
    const watcher = new SessionWatcher(store, { projectsDir })
    appendFileSync(filePath, assistantLine(3).trimEnd())

    await watcher.start()
    try {
      // A complete last line counts straight away, and its offset is remembered
      expect(store.getAll()[0].turns).toHaveLength(3)
      expect((watcher as any).fileOffsets.get(filePath)).toBe(statSync(filePath).size)
      appendFileSync(filePath, '\n' + assistantLine(4))
      await (watcher as any).processFileIncremental(filePath)
      expect(store.getAll()[0].turns).toHaveLength(4)
    } finally {
      await watcher.stop()
    }
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a directory it cannot list', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    chmodSync(join(projectsDir, 'proj'), 0o000)
    await new SessionWatcher(new SessionStore(), { projectsDir }).scanAll()
    chmodSync(join(projectsDir, 'proj'), 0o700)
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`skipped history at ${join(projectsDir, 'proj')}`))
    stderr.mockRestore()
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a transcript it cannot open', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    chmodSync(filePath, 0o000)
    await new SessionWatcher(new SessionStore(), { projectsDir }).scanFiles([filePath])
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('skipped history'))
    stderr.mockRestore()
  })
})
