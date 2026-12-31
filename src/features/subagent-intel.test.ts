import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync, spawn } from 'node:child_process'
import { resolve } from 'node:path'
import {
  classifySubagent,
  scanSubagents,
  scanSessionSubagents,
  detectPatterns,
  type SubagentSignal,
} from './subagent-intel.js'

// ─── classifySubagent ──────────────────────────────────────

describe('classifySubagent', () => {
  it('classifies fix-related descriptions', () => {
    expect(classifySubagent('Fix post-merge build errors')).toBe('fix')
    expect(classifySubagent('Resolve merge conflicts')).toBe('fix')
    expect(classifySubagent('Resolve test file merge conflicts')).toBe('fix')
    expect(classifySubagent('Fix remaining 9 Copilot comments')).toBe('fix')
    expect(classifySubagent('Fix tests missing VariableAgentRunner')).toBe('fix')
  })

  it('classifies query/search descriptions', () => {
    expect(classifySubagent('Query App Insights for undefined file types')).toBe('query')
    expect(classifySubagent('Search codebase for file assertion types')).toBe('query')
    expect(classifySubagent('Search DB scripts for file type schema')).toBe('query')
  })

  it('classifies research/investigation descriptions', () => {
    expect(classifySubagent('Research industry page stability benchmarks')).toBe('research')
    expect(classifySubagent('Investigate Redis timeout issue')).toBe('research')
    expect(classifySubagent('Explore Thunders browser automation')).toBe('research')
    expect(classifySubagent('How multi-app variables work')).toBe('research')
  })

  it('classifies find/trace descriptions', () => {
    expect(classifySubagent('Find Selector.Invalid logic')).toBe('find')
    expect(classifySubagent('Trace StepsToActions pipeline flow')).toBe('find')
    expect(classifySubagent('Find existing DeterministicSelector tests')).toBe('find')
  })

  it('classifies check/verify descriptions', () => {
    expect(classifySubagent('Check DeterministicSelector validation bug')).toBe('check')
    expect(classifySubagent('Verify and resolve Copilot comments')).toBe('fix') // "resolve" wins over "verify"
    expect(classifySubagent('Verify 4 stabilization fixes')).toBe('check')
  })

  it('classifies create/build descriptions', () => {
    expect(classifySubagent('Create Notion DB batch 1')).toBe('create')
    expect(classifySubagent('Draft issue response')).toBe('create')
    expect(classifySubagent('Generate test steps')).toBe('create')
  })

  it('returns other for unclassifiable descriptions', () => {
    expect(classifySubagent('Backfill email on 100 Notion pages')).toBe('other')
    expect(classifySubagent('Download screenshots from blob storage')).toBe('other')
  })
})

// ─── detectPatterns ────────────────────────────────────────

describe('detectPatterns', () => {
  it('groups similar descriptions', () => {
    const signals: SubagentSignal[] = [
      makeSignal('Create Notion DB batch 1'),
      makeSignal('Create Notion DB batch 2'),
      makeSignal('Create Notion DB batch 3'),
      makeSignal('Fix build errors'),
      makeSignal('Something unique'),
    ]

    const patterns = detectPatterns(signals)
    expect(patterns.length).toBe(1)
    expect(patterns[0].pattern).toContain('create notion db batch')
    expect(patterns[0].count).toBe(3)
    expect(patterns[0].category).toBe('create')
  })

  it('returns empty for all unique descriptions', () => {
    const signals: SubagentSignal[] = [
      makeSignal('Fix build errors'),
      makeSignal('Query App Insights'),
      makeSignal('Research benchmarks'),
    ]

    const patterns = detectPatterns(signals)
    expect(patterns.length).toBe(0)
  })

  it('normalizes ticket numbers and hashes', () => {
    const signals: SubagentSignal[] = [
      makeSignal('Fix PR #123 comments'),
      makeSignal('Fix PR #456 comments'),
    ]

    const patterns = detectPatterns(signals)
    expect(patterns.length).toBe(1)
    expect(patterns[0].count).toBe(2)
  })
})

// ─── scanSubagents (with mock filesystem) ──────────────────

const TEST_CWD = '/tmp/test-subagent-intel-project'
const ENCODED = TEST_CWD.replace(/[^a-zA-Z0-9]/g, '-')

// Each test gets its own HOME, so the real project directories are never touched
let PROJECT_DIR: string
let home: string
let previousHome: string | undefined
const previousProfile = process.env.USERPROFILE

beforeEach(() => {
  previousHome = process.env.HOME
  home = mkdtempSync(resolve(tmpdir(), 'clauditor-subagents-'))
  process.env.HOME = home
  process.env.USERPROFILE = home // what homedir() reads on Windows
  PROJECT_DIR = resolve(home, '.claude', 'projects', ENCODED)
})

afterEach(() => {
  process.env.HOME = previousHome
  process.env.USERPROFILE = previousProfile
  rmSync(home, { recursive: true, force: true })
})

describe('scanSubagents', () => {
  beforeEach(() => {
    const sessionDir = resolve(PROJECT_DIR, '00000000-0000-0000-0000-000000000001', 'subagents')
    mkdirSync(sessionDir, { recursive: true })

    writeFileSync(
      resolve(sessionDir, 'agent-a1.meta.json'),
      JSON.stringify({ agentType: 'general-purpose', description: 'Fix build errors' })
    )
    writeFileSync(
      resolve(sessionDir, 'agent-a2.meta.json'),
      JSON.stringify({ agentType: 'Explore', description: 'Find retry logic' })
    )

    // Add a second session
    const sessionDir2 = resolve(PROJECT_DIR, '00000000-0000-0000-0000-000000000002', 'subagents')
    mkdirSync(sessionDir2, { recursive: true })

    writeFileSync(
      resolve(sessionDir2, 'agent-a3.meta.json'),
      JSON.stringify({ agentType: 'general-purpose', description: 'Fix test failures' })
    )
  })

  it('finds a directory whose long name was cut short', () => {
    const cwd = `/tmp/${'deep'.repeat(60)}`
    const name = `${cwd.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)}-abc123`
    const dir = resolve(home, '.claude', 'projects', name, '00000000-0000-0000-0000-000000000003', 'subagents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(resolve(dir, 'agent-c.meta.json'), JSON.stringify({ description: 'Check logs' }))
    expect(scanSubagents(cwd).total).toBe(1)
  })

  const SESSION = '00000000-0000-0000-0000-000000000001'

  // The late writer unblocks a reader that lacks the guard, so the test fails instead of hanging
  function withPipe(name: string, contents: string, check: () => void) {
    const path = resolve(PROJECT_DIR, SESSION, 'subagents', name)
    execFileSync('mkfifo', [path])
    const writer = spawn('sh', ['-c', 'sleep 2; printf %s "$1" > "$0"', path, contents])
    try {
      check()
    } finally {
      writer.kill()
    }
  }

  it.skipIf(process.platform === 'win32')('skips a named pipe in place of a metadata file', () => {
    withPipe('agent-pipe.meta.json', '{"description":"from a pipe"}', () => {
      expect(scanSubagents(TEST_CWD).total).toBe(3)
      expect(scanSessionSubagents(TEST_CWD, SESSION)).toHaveLength(2)
    })
  })

  it.skipIf(process.platform === 'win32')('skips a named pipe in place of a transcript', () => {
    withPipe('agent-a1.jsonl', '{"type":"assistant"}', () => {
      expect(scanSubagents(TEST_CWD).signals.reduce((sum, s) => sum + s.turnCount, 0)).toBe(0)
    })
  })

  const stderrOf = (run: () => void) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      run()
      return stderr.mock.calls.map((call) => String(call[0])).join('')
    } finally {
      stderr.mockRestore()
    }
  }

  it('reports a bad metadata file without quoting it', () => {
    const file = resolve(PROJECT_DIR, SESSION, 'subagents', 'agent-bad.meta.json')
    writeFileSync(file, 'password=synthetic')
    for (const run of [() => scanSubagents(TEST_CWD), () => scanSessionSubagents(TEST_CWD, SESSION)]) {
      const logged = stderrOf(run)
      expect(logged).toContain(`skipped history at ${file}: not valid JSON`)
      expect(logged).not.toContain('password')
    }
  })

  describe('from below the directory the session started in', () => {
    // A real directory tree, so that repository roots can exist
    let base: string
    beforeEach(() => {
      base = realpathSync(mkdtempSync(resolve(tmpdir(), 'clauditor-repo-')))
      mkdirSync(resolve(base, 'repo', 'packages', 'api'), { recursive: true })
      mkdirSync(resolve(base, 'repo', '.git'))
    })
    afterEach(() => {
      rmSync(base, { recursive: true, force: true })
    })

    const startedIn = (dir: string) => {
      const name = dir.replace(/[^a-zA-Z0-9]/g, '-')
      const folder = resolve(home, '.claude', 'projects', name, SESSION, 'subagents')
      mkdirSync(folder, { recursive: true })
      writeFileSync(resolve(folder, 'agent-r.meta.json'), JSON.stringify({ description: 'Check logs' }))
    }

    it('finds a session started at the repository root', () => {
      startedIn(resolve(base, 'repo'))
      expect(scanSessionSubagents(resolve(base, 'repo', 'packages', 'api'), SESSION)).toHaveLength(1)
    })

    it('does not reach past the repository into a parent directory', () => {
      startedIn(base)
      expect(scanSessionSubagents(resolve(base, 'repo'), SESSION)).toEqual([])
      expect(scanSessionSubagents(resolve(base, 'repo', 'packages', 'api'), SESSION)).toEqual([])
    })

    // A directory with a `.git` file, as worktrees and submodules have
    const pointingAt = (gitDir: string, ...path: string[]) => {
      const dir = resolve(base, ...path)
      mkdirSync(dir, { recursive: true })
      writeFileSync(resolve(dir, '.git'), `gitdir: ${gitDir}\n`)
      return dir
    }

    it('finds the session from a worktree inside its own checkout', () => {
      startedIn(resolve(base, 'repo'))
      const tree = pointingAt(resolve(base, 'repo', '.git', 'worktrees', 'x'), 'repo', '.claude', 'worktrees', 'x')
      expect(scanSessionSubagents(tree, SESSION)).toHaveLength(1)
    })

    it('reads a relative worktree pointer', () => {
      startedIn(resolve(base, 'repo'))
      const tree = pointingAt('../../.git/worktrees/x', 'repo', 'trees', 'x')
      expect(scanSessionSubagents(tree, SESSION)).toHaveLength(1)
    })

    it('stops at a submodule', () => {
      startedIn(resolve(base, 'repo'))
      const sub = pointingAt('../.git/modules/lib', 'repo', 'lib')
      expect(scanSessionSubagents(sub, SESSION)).toEqual([])
    })

    it('stops at a worktree that belongs to a repository elsewhere', () => {
      startedIn(resolve(base, 'repo'))
      const tree = pointingAt(resolve(base, 'other', '.git', 'worktrees', 'x'), 'repo', 'borrowed')
      expect(scanSessionSubagents(tree, SESSION)).toEqual([])
    })

    it('does not follow a symlink back into the repository it was reached from', () => {
      startedIn(resolve(base, 'repo'))
      mkdirSync(resolve(base, 'other', 'pkg'), { recursive: true })
      mkdirSync(resolve(base, 'other', '.git'))
      symlinkSync(resolve(base, 'other', 'pkg'), resolve(base, 'repo', 'link'))
      expect(scanSessionSubagents(resolve(base, 'repo', 'link'), SESSION)).toEqual([])
    })

    it('looks at no parent outside a repository', () => {
      startedIn(base)
      mkdirSync(resolve(base, 'plain'))
      expect(scanSessionSubagents(resolve(base, 'plain'), SESSION)).toEqual([])
    })
  })

  it('takes a 200 character name only as it is', () => {
    const cwd = `/${'a'.repeat(199)}`
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-')
    const dir = resolve(home, '.claude', 'projects', `${encoded}-x`, SESSION, 'subagents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(resolve(dir, 'agent-c.meta.json'), JSON.stringify({ description: 'Check logs' }))
    expect(scanSubagents(cwd).total).toBe(0)
  })

  it('finds nothing for a long name when there is no history at all', () => {
    rmSync(resolve(home, '.claude'), { recursive: true, force: true })
    expect(scanSubagents(`/tmp/${'deep'.repeat(60)}`).total).toBe(0)
  })

  it('uses neither directory when two share a long name prefix', () => {
    const cwd = `/tmp/${'deep'.repeat(60)}`
    const prefix = cwd.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)
    for (const name of [`${prefix}-one`, `${prefix}-two`]) {
      const dir = resolve(home, '.claude', 'projects', name, SESSION, 'subagents')
      mkdirSync(dir, { recursive: true })
      writeFileSync(resolve(dir, 'agent-c.meta.json'), JSON.stringify({ description: 'Check logs' }))
    }
    expect(stderrOf(() => expect(scanSubagents(cwd).total).toBe(0))).toContain('2 directories match')
  })

  it.each(['x-other', '-'])('does not take a long directory that only partly matches (%s)', (tail) => {
    const cwd = `/tmp/${'deep'.repeat(60)}`
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-')
    const name = tail === '-' ? `${encoded.slice(0, 200)}abc` : `${encoded.slice(0, 30)}${tail}`
    const dir = resolve(home, '.claude', 'projects', name, SESSION, 'subagents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(resolve(dir, 'agent-c.meta.json'), JSON.stringify({ description: 'Check logs' }))
    expect(scanSubagents(cwd).total).toBe(0)
  })

  it('uses only the directory of this exact working directory', () => {
    expect(scanSubagents(`${TEST_CWD}/child`).total).toBe(0)
    expect(scanSubagents('/tmp').total).toBe(0)
  })

  it('scans all sessions and returns signals', () => {
    const summary = scanSubagents(TEST_CWD)
    expect(summary.total).toBe(3)
    expect(summary.byCategory.fix).toBe(2)
    expect(summary.byCategory.find).toBe(1)
    expect(summary.byAgentType['general-purpose']).toBe(2)
    expect(summary.byAgentType['Explore']).toBe(1)
  })

  it('does not open transcripts when only metadata is wanted', () => {
    const dir = resolve(PROJECT_DIR, '00000000-0000-0000-0000-000000000001', 'subagents')
    writeFileSync(resolve(dir, 'agent-a1.jsonl'), JSON.stringify({ type: 'assistant' }))
    const turns = (metaOnly: boolean) =>
      scanSubagents(TEST_CWD, { metaOnly }).signals.reduce((sum, s) => sum + s.turnCount, 0)
    expect(turns(false)).toBe(1)
    expect(scanSubagents(TEST_CWD).signals.reduce((sum, s) => sum + s.turnCount, 0)).toBe(1)
    expect(turns(true)).toBe(0)
  })

  it('returns empty for non-existent project', () => {
    const summary = scanSubagents('/tmp/no-such-project-ever-xyz')
    expect(summary.total).toBe(0)
  })
})

describe('scanSessionSubagents', () => {
  beforeEach(() => {
    const sessionDir = resolve(PROJECT_DIR, '00000000-0000-0000-0000-000000000001', 'subagents')
    mkdirSync(sessionDir, { recursive: true })

    writeFileSync(
      resolve(sessionDir, 'agent-a1.meta.json'),
      JSON.stringify({ agentType: 'general-purpose', description: 'Fix build errors' })
    )
  })

  it('scans only the specified session', () => {
    const signals = scanSessionSubagents(TEST_CWD, '00000000-0000-0000-0000-000000000001')
    expect(signals.length).toBe(1)
    expect(signals[0].description).toBe('Fix build errors')
  })

  it('does not look in another working directory', () => {
    expect(scanSessionSubagents('/tmp/elsewhere', '00000000-0000-0000-0000-000000000001')).toEqual([])
  })

  it('returns empty for non-existent session', () => {
    const signals = scanSessionSubagents(TEST_CWD, '99999999-9999-9999-9999-999999999999')
    expect(signals.length).toBe(0)
  })
})

// ─── Helpers ──────────────────────────────────────────────

function makeSignal(description: string): SubagentSignal {
  return {
    sessionId: 'test-session',
    agentId: 'agent-test',
    agentType: 'general-purpose',
    description,
    category: classifySubagent(description),
    filesTouched: [],
    turnCount: 5,
    timestamp: Date.now(),
  }
}
