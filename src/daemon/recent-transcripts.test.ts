import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { listRecentTranscripts } from './recent-transcripts.js'

const HOUR = 60 * 60 * 1000
const limits = { maxAgeMs: 24 * HOUR, maxFiles: 10, maxBytes: 1000 }

describe('listRecentTranscripts', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clauditor-recent-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function add(name: string, ageHours: number, bytes = 10) {
    const path = join(dir, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'x'.repeat(bytes))
    const when = new Date(Date.now() - ageHours * HOUR)
    await utimes(path, when, when)
  }

  async function list(overrides: Partial<typeof limits> = {}) {
    const found = await listRecentTranscripts(dir, { ...limits, ...overrides })
    return found.map((f) => relative(dir, f.path))
  }

  it('returns newest first across projects', async () => {
    await add('a/old.jsonl', 5)
    await add('b/new.jsonl', 1)
    await add('a/mid.jsonl', 3)
    expect(await list()).toEqual(['b/new.jsonl', 'a/mid.jsonl', 'a/old.jsonl'])
  })

  it('skips files older than the age limit and non-transcripts', async () => {
    await add('a/fresh.jsonl', 1)
    await add('a/stale.jsonl', 48)
    await add('a/notes.txt', 1)
    expect(await list()).toEqual(['a/fresh.jsonl'])
  })

  it('skips subagent transcripts', async () => {
    await add('a/main.jsonl', 2)
    await add('a/main/subagents/agent-1.jsonl', 1)
    expect(await list()).toEqual(['a/main.jsonl'])
  })

  it('stops at the file limit', async () => {
    await add('a/1.jsonl', 1)
    await add('a/2.jsonl', 2)
    await add('a/3.jsonl', 3)
    expect(await list({ maxFiles: 2 })).toEqual(['a/1.jsonl', 'a/2.jsonl'])
  })

  it('leaves out files that would exceed the byte budget but keeps smaller older ones', async () => {
    await add('a/huge.jsonl', 1, 5000)
    await add('a/first.jsonl', 2, 600)
    await add('a/second.jsonl', 3, 600)
    await add('a/small.jsonl', 4, 300)
    expect(await list()).toEqual(['a/first.jsonl', 'a/small.jsonl'])
  })

  it('returns nothing for a missing directory', async () => {
    expect(await listRecentTranscripts(join(dir, 'nope'), limits)).toEqual([])
  })
})
