import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFile, chmod, mkdir, mkdtemp, rm, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const output = vi.fn()
let cwd: string | undefined
let source: string | undefined
vi.mock('./shared.js', async (original) => ({
  ...(await original<typeof import('./shared.js')>()),
  readStdin: async () => JSON.stringify({ session_id: 't', cwd, source }),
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
    source = undefined
    vi.clearAllMocks()
    vi.resetModules()
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(async () => {
    stderr.mockRestore()
    process.env.HOME = previousHome
    if (previousProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousProfile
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
    return { context: (output.mock.calls[0][0].hookSpecificOutput?.additionalContext ?? '') as string, scanned }
  }

  const logged = () => stderr.mock.calls.map((call) => String(call[0])).join('')

  it('sends its briefing in the field Claude Code reads for SessionStart', async () => {
    await transcript('p/s', { body: brokenCache() })
    await run()
    expect(output.mock.calls[0][0]).toEqual({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: expect.stringContaining('broken cache'),
      },
    })
  })

  it('does not inject saved handoffs, from this project or another', async () => {
    cwd = '/work/here'
    for (const [dir, project] of [['-work-here', '/work/here'], ['-work-other', '/work/other']]) {
      await mkdir(join(home, '.clauditor/sessions', dir), { recursive: true })
      await writeFile(
        join(home, '.clauditor/sessions', dir, `${Date.now()}.md`),
        `**Project:** ${project}\nsaved-handoff-text\n`,
      )
    }
    await run()
    expect(output.mock.calls[0][0]).toEqual({})
  })

  it('warns about a recent session with broken cache, reading only its end', async () => {
    const path = await transcript('p/s', { body: brokenCache() })
    expect((await run()).context).toContain('broken cache')
    expect(reads.tail.mock.calls).toEqual([[path, 5 * MB]])
    expect(reads.whole).not.toHaveBeenCalled()
    expect(logged()).toBe('')
  })

  it('warns about a session too large for suggestions, and says it was left out', async () => {
    cwd = '/work/repo'
    await transcript('-work-repo/s', { body: brokenCache(), padBytes: 150 * MB })
    const { context, scanned } = await run()
    expect(context).toContain('broken cache')
    expect(scanned).toEqual([])
    expect(logged()).toContain('selected 0 of 1 recent sessions (limit 50 sessions, 100 MB)')
  })

  it('keeps the whole sessions it parses within 100 MB', async () => {
    cwd = '/work/repo'
    const newer = await transcript('-work-repo/newer', { padBytes: 60 * MB, ageMs: HOUR })
    await transcript('-work-repo/older', { padBytes: 60 * MB, ageMs: 2 * HOUR })
    expect((await run()).scanned).toEqual([newer])
  })

  it('parses at most 50 whole sessions, and health checks 5 per project and 20 in all', async () => {
    cwd = '/work/repo'
    for (let i = 0; i < 60; i++) await transcript(`-work-repo/s${i}`)
    for (let project = 0; project < 4; project++) {
      for (let i = 0; i < 6; i++) await transcript(`p${project}/s${i}`)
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
    cwd = '/work/repo'
    await transcript('-work-repo/two-days', { body: brokenCache(), ageMs: 2 * DAY })
    const recent = await transcript('-work-repo/six-days', { ageMs: 6 * DAY })
    await transcript('-work-repo/eight-days', { ageMs: 8 * DAY })
    const { context, scanned } = await run()
    expect(context).toBe('')
    expect(scanned.sort()).toEqual([join(recent, '..', 'two-days.jsonl'), recent].sort())
  })

  it('warns about an output spike after a resume', async () => {
    const body = jsonl([{ type: 'summary', summary: 's' }, ...turns([{}, {}, {}, { output: 200_000 }])])
    await transcript('p/s', { body })
    expect((await run()).context).toContain('token explosion')
  })

  const boundary = { type: 'system', subtype: 'compact_boundary' }
  const spike = { output: 200_000 }

  it('warns about a spike after a compaction', async () => {
    await transcript('p/s', { body: jsonl([boundary, ...turns([{}, {}, {}, spike])]) })
    expect((await run()).context).toContain('token explosion')
  })

  it('ignores a spike from before the last compaction', async () => {
    await transcript('p/s', { body: jsonl([...turns([spike]), boundary, ...turns([{}, {}, {}])]) })
    expect((await run()).context).toBe('')
  })

  it('finds a compaction that is older than the part of the file it reads', async () => {
    const body = jsonl([boundary]) + 'x'.repeat(6 * MB) + '\n' + jsonl(turns([{}, {}, {}, spike]))
    await transcript('p/s', { body })
    expect((await run()).context).toContain('token explosion')
  })

  it('does not call a large session resumed without a compaction', async () => {
    await transcript('p/s', { body: jsonl(turns([{}, {}, {}, spike])), padBytes: 6 * MB })
    expect((await run()).context).toBe('')
  })

  it('says how many sessions the health limits left out', async () => {
    for (let i = 0; i < 8; i++) await transcript(`p/s${i}`)
    await run()
    expect(logged()).toContain('health checked 5 of 8 sessions from the past day')
  })

  it('says so when a large session has too few turns at its end', async () => {
    await transcript('p/s', { body: brokenCache() + 'x'.repeat(6 * MB) + '\n' })
    expect((await run()).context).toBe('')
    expect(logged()).toContain('health not checked')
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
    expect(logged()).toContain('health not checked')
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
    cwd = '/work/repo'
    for (const name of ['one', 'two', 'three']) await transcript(`-work-repo/${name}`, { body })
    expect((await run()).context).toContain('skill suggestion')
  })

  const repeated = () => jsonl(turns([{}, {}, {}], ['make lint', 'make test', 'make ship']))

  it('never suggests commands from another project', async () => {
    cwd = '/work/repo'
    for (const name of ['one', 'two', 'three']) await transcript(`-work-other/${name}`, { body: repeated() })
    await transcript('-work-repo/s')
    expect((await run()).context).toBe('')
  })

  it('redacts a secret typed into a repeated command', async () => {
    cwd = '/work/repo'
    const fake = 'not-a-real-password'
    const body = jsonl(turns([{}, {}, {}], [`curl -u me:${fake} x`, 'make test', 'make ship']))
    for (const name of ['one', 'two', 'three']) await transcript(`-work-repo/${name}`, { body })
    const { context } = await run()
    expect(context).toContain('me:[REDACTED]')
    expect(context).not.toContain(fake)
  })

  it.each(['resume', 'clear', 'compact'])('does not offer a skill on %s', async (value) => {
    cwd = '/work/repo'
    source = value
    for (const name of ['one', 'two', 'three']) await transcript(`-work-repo/${name}`, { body: repeated() })
    expect((await run()).context).toBe('')
  })

  it('offers a skill only once', async () => {
    cwd = '/work/repo'
    for (const name of ['one', 'two', 'three']) await transcript(`-work-repo/${name}`, { body: repeated() })
    expect((await run()).context).toContain('skill suggestion')
    output.mockClear()
    vi.resetModules()
    expect((await run()).context).toBe('')
  })

  it('leaves out the session that is starting', async () => {
    await transcript('p/t', { body: brokenCache() })
    expect((await run()).context).toBe('')
  })

  it('names the project a warning came from', async () => {
    await transcript('-work-other/s', { body: brokenCache() })
    expect((await run()).context).toContain('Seen in: -work-other.')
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
    await transcript('-work-repo/s')
    await run()
    expect(reads.subagents).toHaveBeenCalledWith('/work/repo', { metaOnly: true })
  })
})
