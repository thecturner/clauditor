import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { listRecentTranscripts, newestPerProject, selectWithinBudget, type Transcript } from './recent-transcripts.js'

const HOUR = 60 * 60 * 1000

describe('listRecentTranscripts', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clauditor-recent-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function add(name: string, ageHours: number) {
    const path = join(dir, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'x')
    const when = new Date(Date.now() - ageHours * HOUR)
    await utimes(path, when, when)
  }

  const list = async () => listRecentTranscripts(dir, 24 * HOUR)

  it('returns newest first across projects, tagged with the project', async () => {
    await add('a/old.jsonl', 5)
    await add('b/new.jsonl', 1)
    await add('a/mid.jsonl', 3)
    expect((await list()).map((t) => [relative(dir, t.path), t.project])).toEqual([
      ['b/new.jsonl', 'b'],
      ['a/mid.jsonl', 'a'],
      ['a/old.jsonl', 'a'],
    ])
  })

  it('tags nested files with their top-level project', async () => {
    await add('a/nested/x.jsonl', 1)
    expect((await list()).map((t) => t.project)).toEqual(['a'])
  })

  it('skips old files, non-transcripts and subagents', async () => {
    await add('a/fresh.jsonl', 1)
    await add('a/stale.jsonl', 48)
    await add('a/notes.txt', 1)
    await add('a/fresh/subagents/agent-1.jsonl', 1)
    expect((await list()).map((t) => relative(dir, t.path))).toEqual(['a/fresh.jsonl'])
  })

  it.skipIf(process.platform === 'win32')('skips a named pipe, which would block the reader', async () => {
    await mkdir(join(dir, 'a'), { recursive: true })
    execFileSync('mkfifo', [join(dir, 'a', 'pipe.jsonl')])
    expect(await list()).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('passes over a link that points nowhere', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clauditor-dangling-'))
    await writeFile(join(dir, 'real.jsonl'), '')
    await symlink(join(dir, 'gone'), join(dir, 'broken.jsonl'))
    try {
      expect(await listRecentTranscripts(dir, HOUR)).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('is silent for a missing directory and reports other errors', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    expect(await listRecentTranscripts(join(dir, 'nope'), HOUR)).toEqual([])
    expect(stderr).not.toHaveBeenCalled()

    await add('file', 1)
    expect(await listRecentTranscripts(join(dir, 'file'), HOUR)).toEqual([])
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('skipped history'))
    stderr.mockRestore()
  })
})

const t = (path: string, size: number, project = 'a'): Transcript => ({ path, project, size, mtimeMs: 0 })

describe('selectWithinBudget', () => {
  it('stops at the file limit', () => {
    const picked = selectWithinBudget([t('1', 1), t('2', 1), t('3', 1)], { maxFiles: 2, maxBytes: 100 })
    expect(picked.map((x) => x.path)).toEqual(['1', '2'])
  })

  it('takes a file that exactly fills the budget', () => {
    expect(selectWithinBudget([t('1', 1000)], { maxFiles: 1, maxBytes: 1000 })).toHaveLength(1)
  })

  it('passes over files that do not fit and keeps smaller older ones', () => {
    const files = [t('huge', 5000), t('first', 600), t('second', 600), t('small', 300)]
    const picked = selectWithinBudget(files, { maxFiles: 10, maxBytes: 1000 })
    expect(picked.map((x) => x.path)).toEqual(['first', 'small'])
  })
})

describe('newestPerProject', () => {
  it('limits each project and then the total', () => {
    const files = [t('a1', 1), t('a2', 1), t('a3', 1), t('b1', 1, 'b'), t('c1', 1, 'c')]
    const picked = newestPerProject(files, { perProject: 2, total: 3 })
    expect(picked.map((x) => x.path)).toEqual(['a1', 'a2', 'b1'])
  })
})
