import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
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

  it('tells apart long directory names that share their first 200 characters', () => {
    const cwd = `/tmp/${'deep'.repeat(60)}`
    const prefix = cwd.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)
    const project = (suffix: string, startedIn: string, description: string) => {
      const root = resolve(home, '.claude', 'projects', `${prefix}-${suffix}`)
      const dir = resolve(root, '00000000-0000-0000-0000-000000000003', 'subagents')
      mkdirSync(dir, { recursive: true })
      writeFileSync(resolve(root, 's.jsonl'), JSON.stringify({ type: 'user', cwd: startedIn }) + '\n')
      writeFileSync(resolve(dir, 'agent-c.meta.json'), JSON.stringify({ description }))
    }
    project('aaa', `${cwd}-sibling`, 'the sibling')
    project('zzz', cwd, 'ours')
    expect(scanSubagents(cwd).signals.map((s) => s.description)).toEqual(['ours'])
  })

  it('encodes every character that is not a letter or a number', () => {
    const dir = resolve(home, '.claude', 'projects', '-w-a-b-c-d', '00000000-0000-0000-0000-000000000004', 'subagents')
    mkdirSync(dir, { recursive: true })
    writeFileSync(resolve(dir, 'agent-d.meta.json'), JSON.stringify({ description: 'Check logs' }))
    expect(scanSubagents('/w/a.b_c d').total).toBe(1)
  })

  it.skipIf(process.platform === 'win32')('skips a named pipe in place of a metadata file', () => {
    const dir = resolve(PROJECT_DIR, '00000000-0000-0000-0000-000000000001', 'subagents')
    const pipe = resolve(dir, 'agent-pipe.meta.json')
    execFileSync('mkfifo', [pipe])
    // If the pipe were opened, this writer would feed it a fourth agent instead of hanging the run
    const writer = spawn('sh', ['-c', 'echo \'{"description":"from the pipe"}\' > "$0"', pipe])
    try {
      expect(scanSubagents(TEST_CWD).total).toBe(3)
    } finally {
      writer.kill()
    }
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
    const signals = scanSessionSubagents('00000000-0000-0000-0000-000000000001')
    expect(signals.length).toBe(1)
    expect(signals[0].description).toBe('Fix build errors')
  })

  it('finds the session whatever directory it started in', () => {
    const other = resolve(home, '.claude', 'projects', '-zzz-elsewhere', '00000000-0000-0000-0000-0000000000aa', 'subagents')
    mkdirSync(other, { recursive: true })
    writeFileSync(resolve(other, 'agent-b.meta.json'), JSON.stringify({ description: 'Check logs' }))
    expect(scanSessionSubagents('00000000-0000-0000-0000-0000000000aa')).toHaveLength(1)
  })

  it('returns empty for non-existent session', () => {
    const signals = scanSessionSubagents('99999999-9999-9999-9999-999999999999')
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
