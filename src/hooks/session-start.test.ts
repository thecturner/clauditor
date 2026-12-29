import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFile, mkdir, mkdtemp, rm, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const output = vi.fn()
vi.mock('./shared.js', async (original) => ({
  ...(await original<typeof import('./shared.js')>()),
  readStdin: async () => JSON.stringify({ session_id: 't' }),
  outputDecision: (decision: unknown) => output(decision),
}))

const MB = 1024 * 1024
const HOUR = 60 * 60 * 1000

/** A turn whose cache has stopped being read and keeps being rebuilt. */
function brokenCacheTurns(): string {
  return [1000, 2000, 3000, 4000]
    .flatMap((created, i) => [
      { type: 'user', uuid: `u${i}`, message: { role: 'user', content: 'go' } },
      {
        type: 'assistant',
        uuid: `a${i}`,
        message: {
          role: 'assistant',
          content: [],
          usage: {
            input_tokens: 10,
            output_tokens: 10,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: created,
          },
        },
      },
    ])
    .map((record) => JSON.stringify(record))
    .join('\n') + '\n'
}

describe('session-start hook', () => {
  let home: string
  let previousHome: string | undefined

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'clauditor-hook-'))
    previousHome = process.env.HOME
    process.env.HOME = home
    output.mockClear()
    vi.resetModules()
  })
  afterEach(async () => {
    process.env.HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })

  async function transcript(padBytes: number, ageHours = 1) {
    const dir = join(home, '.claude', 'projects', 'p')
    await mkdir(dir, { recursive: true })
    const path = join(dir, 's.jsonl')
    await writeFile(path, '')
    if (padBytes) await truncate(path, padBytes)
    await appendFile(path, '\n' + brokenCacheTurns())
    const when = new Date(Date.now() - ageHours * HOUR)
    await utimes(path, when, when)
  }

  async function run(): Promise<string> {
    await import('./session-start.js')
    await vi.waitFor(() => expect(output).toHaveBeenCalled(), { timeout: 4000 })
    return output.mock.calls[0][0].additionalContext ?? ''
  }

  it('warns about a recent session with broken cache', async () => {
    await transcript(0)
    expect(await run()).toContain('broken cache')
  })

  it('still warns when the session is too large to read whole', async () => {
    await transcript(150 * MB)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await run()).toContain('broken cache')
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('read 0 of 1 recent sessions'))
    stderr.mockRestore()
  })

  it('never scans the whole history', async () => {
    const { SessionWatcher } = await import('../daemon/watcher.js')
    const scanAll = vi.spyOn(SessionWatcher.prototype, 'scanAll')
    const scanFiles = vi.spyOn(SessionWatcher.prototype, 'scanFiles')
    await transcript(0)
    await run()
    expect(scanFiles).toHaveBeenCalled()
    expect(scanAll).not.toHaveBeenCalled()
  })

  it('does not warn about a session older than a day', async () => {
    await transcript(0, 48)
    expect(await run()).toBe('')
  })
})
