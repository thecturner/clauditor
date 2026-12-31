import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFile, chmod, mkdir, mkdtemp, rm, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const output = vi.fn()
let cwd: string | undefined
vi.mock('./shared.js', async (original) => ({
  ...(await original<typeof import('./shared.js')>()),
  readStdin: async () => JSON.stringify({ session_id: 't', cwd }),
  outputDecision: (decision: unknown) => output(decision),
}))

// Record how the hook reads, while keeping the real behavior
const reads = { tail: vi.fn(), whole: vi.fn(), subagents: vi.fn() }
vi.mock('../daemon/parser.js', async (original) => {
  const real = await original<typeof import('../daemon/parser.js')>()
  return {
    ...real,
    parseJsonlTail: (path: string, bytes: number) => (reads.tail(path, bytes), real.parseJsonlTail(path, bytes)),
    parseJsonlFile: (path: string) => (reads.whole(path), real.parseJsonlFile(path)),
  }
})
vi.mock('../features/subagent-intel.js', async (original) => {
  const real = await original<typeof import('../features/subagent-intel.js')>()
  return {
    ...real,
    scanSubagents: (dir: string, options?: { metaOnly?: boolean }) =>
      (reads.subagents(dir, options), real.scanSubagents(dir, options)),
  }
})

const MB = 1024 * 1024
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

const jsonl = (records: object[]) => records.map((record) => JSON.stringify(record)).join('\n') + '\n'

function turns(usages: Array<{ output?: number; created?: number }>, command?: string[]) {
  return usages.flatMap(({ output = 10, created = 0 }, i) => [
    { type: 'user', uuid: `u${i}`, message: { role: 'user', content: 'go' } },
    {
      type: 'assistant',
      uuid: `a${i}`,
      message: {
        role: 'assistant',
        content: command ? [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: command[i] } }] : [],
        usage: {
          input_tokens: 10,
          output_tokens: output,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: created,
        },
      },
    },
  ])
}

/** Four turns whose cache has stopped being read and keeps being rebuilt. */
const brokenCache = () => jsonl(turns([1000, 2000, 3000, 4000].map((created) => ({ created }))))
const quiet = () => jsonl(turns([{}, {}, {}]))

describe('session-start hook', () => {
  let home: string
  let previousHome: string | undefined
  const previousProfile = process.env.USERPROFILE
  let stderr: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'clauditor-hook-'))
    previousHome = process.env.HOME
    process.env.HOME = home
    process.env.USERPROFILE = home // what homedir() reads on Windows
    cwd = undefined
    vi.clearAllMocks()
    vi.resetModules()
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(async () => {
    stderr.mockRestore()
    process.env.HOME = previousHome
    process.env.USERPROFILE = previousProfile
    await rm(home, { recursive: true, force: true })
  })

  async function transcript(
    name: string,
    { body = quiet(), padBytes = 0, ageMs = HOUR }: { body?: string; padBytes?: number; ageMs?: number } = {},
  ) {
    const path = join(home, '.claude', 'projects', `${name}.jsonl`)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, '')
    if (padBytes) await truncate(path, padBytes)
    await appendFile(path, (padBytes ? '\n' : '') + body)
    const when = new Date(Date.now() - ageMs)
    await utimes(path, when, when)
    return path
  }

  /** Run the hook and return what it injected, plus the files it parsed whole. */
  async function run() {
    const { SessionWatcher } = await import('../daemon/watcher.js')
    const scanAll = vi.spyOn(SessionWatcher.prototype, 'scanAll')
    const scanFiles = vi.spyOn(SessionWatcher.prototype, 'scanFiles')
    await import('./session-start.js')
    await vi.waitFor(() => expect(output).toHaveBeenCalled(), { timeout: 4000 })
    const scanned: string[] = scanFiles.mock.calls[0]?.[0] ?? []
    scanAll.mock.calls.length && scanned.push('the whole history')
    scanFiles.mockRestore()
    scanAll.mockRestore()
    return { context: (output.mock.calls[0][0].additionalContext ?? '') as string, scanned }
  }

  const logged = () => stderr.mock.calls.map((call) => String(call[0])).join('')

  it('warns about a recent session with broken cache, reading only its end', async () => {
    const path = await transcript('p/s', { body: brokenCache() })
    expect((await run()).context).toContain('broken cache')
    expect(reads.tail.mock.calls).toEqual([[path, 5 * MB]])
    expect(reads.whole).not.toHaveBeenCalled()
    expect(logged()).toBe('')
  })

  it('warns about a session too large for suggestions, and says it was left out', async () => {
    await transcript('p/s', { body: brokenCache(), padBytes: 150 * MB })
    const { context, scanned } = await run()
    expect(context).toContain('broken cache')
    expect(scanned).toEqual([])
    expect(logged()).toContain('selected 0 of 1 recent sessions (limit 50 sessions, 100 MB)')
  })

  it('keeps the whole sessions it parses within 100 MB', async () => {
    const newer = await transcript('p/newer', { padBytes: 60 * MB, ageMs: HOUR })
    await transcript('p/older', { padBytes: 60 * MB, ageMs: 2 * HOUR })
    expect((await run()).scanned).toEqual([newer])
  })

  it('parses at most 50 whole sessions, and health checks 5 per project and 20 in all', async () => {
    for (let project = 0; project < 5; project++) {
      for (let i = 0; i < 12; i++) await transcript(`p${project}/s${i}`)
    }
    expect((await run()).scanned).toHaveLength(50)
    expect(reads.tail).toHaveBeenCalledTimes(20)
  })

  it('health checks no more than 5 sessions of one project', async () => {
    for (let i = 0; i < 8; i++) await transcript(`p/s${i}`)
    await run()
    expect(reads.tail).toHaveBeenCalledTimes(5)
  })

  it('looks back a day for health and a week for suggestions', async () => {
    await transcript('p/two-days', { body: brokenCache(), ageMs: 2 * DAY })
    await transcript('q/thirty-hours', { body: brokenCache(), ageMs: 30 * HOUR })
    const recent = await transcript('p/six-days', { ageMs: 6 * DAY })
    await transcript('p/eight-days', { ageMs: 8 * DAY })
    const { context, scanned } = await run()
    expect(context).toBe('')
    expect(scanned.sort()).toEqual(
      [join(recent, '..', 'two-days.jsonl'), join(recent, '..', '..', 'q', 'thirty-hours.jsonl'), recent].sort()
    )
  })

  it('warns about an output spike after a resume', async () => {
    const body = jsonl([{ type: 'summary', summary: 's' }, ...turns([{}, {}, {}, { output: 200_000 }])])
    await transcript('p/s', { body })
    expect((await run()).context).toContain('token explosion')
  })

  const spike = { output: 200_000 }
  const summary = { type: 'summary', summary: 's' }
  const spiked = () => jsonl(turns([{}, {}, {}, spike]))

  it('does not treat an ordinary compaction as a resume', async () => {
    const boundary = { type: 'system', subtype: 'compact_boundary' }
    await transcript('p/s', { body: jsonl([boundary]) + spiked() })
    expect((await run()).context).toBe('')
  })

  it.each([summary, { type: 'compact_boundary' }])('finds a $type marker older than the part it reads', async (marker) => {
    await transcript('p/s', { body: jsonl([marker]) + 'x'.repeat(6 * MB) + '\n' + spiked() })
    expect((await run()).context).toContain('token explosion')
  })

  it('finds a marker in the record the cut goes through', async () => {
    const marker = { ...summary, padding: 'x'.repeat(6 * MB) }
    await transcript('p/s', { body: jsonl([marker]) + spiked() })
    expect((await run()).context).toContain('token explosion')
  })

  it('does not call a large session resumed without a marker', async () => {
    await transcript('p/s', { body: spiked(), padBytes: 6 * MB })
    expect((await run()).context).toBe('')
  })

  it('names cache invalidation after a resume', async () => {
    await transcript('p/s', { body: jsonl([summary]) + brokenCache() })
    expect((await run()).context).toContain('cache invalidation')
  })

  it('says so when a large session has 3 replies in the part read', async () => {
    await transcript('p/s', { body: jsonl(turns([{}, {}, {}])), padBytes: 6 * MB })
    await run()
    expect(logged()).toContain('health only partly checked, 3 replies')
  })

  it('says nothing about a resumed session with no anomaly', async () => {
    await transcript('p/s', { body: jsonl([summary]) + quiet() })
    expect((await run()).context).toBe('')
  })

  it('warns at 23 hours and not at 25', async () => {
    await transcript('p/s', { body: brokenCache(), ageMs: 25 * HOUR })
    await transcript('q/s', { body: jsonl([summary]) + spiked(), ageMs: 23 * HOUR })
    const { context } = await run()
    expect(context).toContain('token explosion')
    expect(context).not.toContain('broken cache')
  })

  it('takes suggestions from 6.95 days back and not from 7.05', async () => {
    const inside = await transcript('p/inside', { ageMs: 6.95 * DAY })
    await transcript('p/outside', { ageMs: 7.05 * DAY })
    expect((await run()).scanned).toEqual([inside])
  })

  it('lists at most 3 warnings', async () => {
    for (const [i, created] of [3000, 4000, 9000, 2000].entries()) {
      await transcript(`p${i}/s`, { body: jsonl(turns([1000, 2000, 3000, created].map((c) => ({ created: c })))) })
    }
    expect((await run()).context.match(/broken cache/g)).toHaveLength(3)
  })

  it('logs nothing for a large session with 4 replies in the part read', async () => {
    await transcript('p/s', { body: jsonl(turns([{}, {}, {}, {}])), padBytes: 6 * MB })
    await run()
    expect(logged()).not.toContain('partly checked')
  })

  it('reports a failure to read subagent data', async () => {
    cwd = '/work/repo'
    reads.subagents.mockImplementationOnce(() => {
      throw new Error('boom')
    })
    await run()
    expect(logged()).toContain('skipped history at subagent data: boom')
  })

  it('says how many sessions the health limits left out', async () => {
    for (let i = 0; i < 8; i++) await transcript(`p/s${i}`)
    await run()
    expect(logged()).toContain('health checked 5 of 8 sessions from the past day')
  })

  it('says so when a large session has too few turns at its end', async () => {
    await transcript('p/s', { body: brokenCache() + 'x'.repeat(6 * MB) + '\n' })
    expect((await run()).context).toBe('')
    expect(logged()).toContain('health only partly checked')
  })

  it('keeps checking past a new session that has barely started', async () => {
    await transcript('p/new', { body: jsonl(turns([{}])), ageMs: HOUR })
    await transcript('p/old', { body: brokenCache(), ageMs: 2 * HOUR })
    expect((await run()).context).toContain('broken cache')
    expect(logged()).toBe('')
  })

  it('checks a session with exactly three turns', async () => {
    await transcript('p/s', { body: jsonl(turns([1000, 2000, 3000].map((created) => ({ created })))) })
    expect((await run()).context).toContain('broken cache')
  })

  it('says so when only two turns of a large session fit', async () => {
    await transcript('p/s', { body: jsonl(turns([{}, {}])), padBytes: 6 * MB })
    await run()
    expect(logged()).toContain('health only partly checked')
  })

  it('drops identical warnings', async () => {
    await transcript('p/a', { body: brokenCache() })
    await transcript('p/b', { body: brokenCache() })
    expect((await run()).context.match(/broken cache/g)).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('carries on past a transcript it cannot open, and reports it', async () => {
    // Too large for the suggestion scan, so only the health check opens it
    const locked = await transcript('p/locked', { padBytes: 150 * MB, ageMs: HOUR })
    await chmod(locked, 0o000)
    await transcript('p/s', { body: brokenCache(), ageMs: 2 * HOUR })
    expect((await run()).context).toContain('broken cache')
    expect(logged()).toContain(`skipped history at ${locked}`)
  })

  it('suggests a skill for a workflow repeated across sessions', async () => {
    const body = jsonl(turns([{}, {}, {}], ['make lint', 'make test', 'make ship']))
    for (const project of ['one', 'two', 'three']) await transcript(`${project}/s`, { body })
    expect((await run()).context).toContain('skill suggestion')
  })

  it('cuts a subagent description to one short line', async () => {
    cwd = '/work/repo'
    const session = join(home, '.claude', 'projects', '-work-repo', '00000000-0000-0000-0000-000000000001')
    await mkdir(join(session, 'subagents'), { recursive: true })
    const description = 'do the thing\n' + 'very '.repeat(100)
    for (const i of [1, 2, 3]) {
      await writeFile(join(session, 'subagents', `agent-a${i}.meta.json`), JSON.stringify({ description }))
    }
    const { context } = await run()
    expect(context).toContain(`"do the thing ${'very '.repeat(100)}`.slice(0, 101) + '"')
    // Every copy of the description is the cut one
    expect(context).not.toContain('do the thing\n')
    expect(context).not.toContain('very '.repeat(20))
  })

  it('reads subagent descriptions only, not their transcripts', async () => {
    cwd = '/work/repo'
    await run()
    expect(reads.subagents).toHaveBeenCalledWith('/work/repo', { metaOnly: true })
  })
})
