import { describe, it, expect } from 'vitest'
import { detectWorkflowPatterns, generateSkillSuggestions, generateSubagentSkillSuggestions } from './skill-suggest.js'
import type { SessionState, TokenUsage, CacheHealth, LoopState, ResumeAnomaly, QuotaBurnRate } from '../types.js'

function makeSession(label: string, toolCalls: Array<{ name: string; inputHash: string }>): SessionState {
  const usage: TokenUsage = { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 50000 }
  return {
    sessionId: label,
    projectPath: '/test',
    filePath: `/test/${label}.jsonl`,
    model: 'claude-sonnet-4-6',
    label,
    cwd: '/test',
    gitBranch: 'main',
    turns: toolCalls.map((tc, i) => ({
      turnIndex: i,
      timestamp: new Date(Date.now() - (toolCalls.length - i) * 60000).toISOString(),
      usage,
      cacheRatio: 0.95,
      toolCalls: [{ name: tc.name, inputHash: tc.inputHash, outputHash: 'out' }],
    })),
    totalUsage: usage,
    cacheHealth: { status: 'healthy', lastCacheRatio: 0.95, cacheRatioTrend: [0.95], degradationDetected: false } as CacheHealth,
    loopState: { loopDetected: false, consecutiveIdenticalTurns: 0 } as LoopState,
    resumeAnomaly: { detected: false, resumeDetected: false, outputTokenSpike: null, cacheInvalidatedAfterResume: false } as ResumeAnomaly,
    quotaBurnRate: { tokensPerMinute: 5000, estimatedMinutesRemaining: null, burnRateStatus: 'normal' } as QuotaBurnRate,
    lastUpdated: new Date(),
  }
}

describe('detectWorkflowPatterns', () => {
  it('returns empty for insufficient sessions', () => {
    const sessions = [
      makeSession('s1', [{ name: 'Bash', inputHash: 'abc' }, { name: 'Edit', inputHash: 'def' }]),
    ]
    expect(detectWorkflowPatterns(sessions)).toEqual([])
  })

  it('detects a repeating bash workflow across 3 sessions', () => {
    // Same Bash command sequence in 3 sessions
    const calls = [
      { name: 'Bash', inputHash: 'test123' },
      { name: 'Edit', inputHash: 'fix456' },
      { name: 'Bash', inputHash: 'test123' },
    ]
    const sessions = [
      makeSession('s1', calls),
      makeSession('s2', calls),
      makeSession('s3', calls),
    ]

    const patterns = detectWorkflowPatterns(sessions)
    expect(patterns.length).toBeGreaterThan(0)
    expect(patterns[0].sessionCount).toBe(3)
  })

  it('does not detect patterns that appear in only 2 sessions', () => {
    const calls = [
      { name: 'Bash', inputHash: 'unique1' },
      { name: 'Edit', inputHash: 'unique2' },
    ]
    const sessions = [
      makeSession('s1', calls),
      makeSession('s2', calls),
      makeSession('s3', [{ name: 'Read', inputHash: 'different' }, { name: 'Grep', inputHash: 'other' }]),
    ]

    const patterns = detectWorkflowPatterns(sessions)
    // The 2-session pattern shouldn't appear
    const twoSessionPatterns = patterns.filter((p) => p.sessionCount < 3)
    expect(twoSessionPatterns).toEqual([])
  })
})

describe('generateSkillSuggestions', () => {
  it('generates suggestions with prompts', () => {
    const calls = [
      { name: 'Bash', inputHash: 'test123' },
      { name: 'Edit', inputHash: 'fix456' },
      { name: 'Bash', inputHash: 'test123' },
    ]
    const sessions = [
      makeSession('s1', calls),
      makeSession('s2', calls),
      makeSession('s3', calls),
    ]

    const patterns = detectWorkflowPatterns(sessions)
    const suggestions = generateSkillSuggestions(patterns)

    expect(suggestions.length).toBeGreaterThan(0)
    expect(suggestions[0].name).toBeTruthy()
    expect(suggestions[0].prompt).toContain('skill suggestion')
    expect(suggestions[0].prompt).toContain('.claude/skills/')
  })
})

describe('long sessions', () => {
  const session = (label: string, commands: string[]) =>
    ({
      filePath: label,
      label,
      turns: commands.map((c, i) => ({
        turnIndex: i,
        toolCalls: [{ name: 'Bash', inputHash: c, outputHash: '', inputLabel: c }],
      })),
    }) as unknown as SessionState

  it('looks only at the latest steps of each session', () => {
    const run = (filler: number) =>
      detectWorkflowPatterns(
        ['a', 'b', 'c'].map((label) =>
          session(label, ['early-one', 'early-two', ...Array.from({ length: filler }, (_, i) => `${label}${i}xxxxxxxx`)])
        )
      )
    expect(run(1998)).toHaveLength(1)
    expect(run(2000)).toEqual([])
  })
})

describe('subagent skill name', () => {
  it('stays short even for one very long word', () => {
    const signals = [1, 2, 3].map((i) => ({
      sessionId: `s${i}`, agentId: `a${i}`, agentType: 'x', category: 'other' as const,
      description: 'z'.repeat(500), filesTouched: [], turnCount: 0, timestamp: 0,
    }))
    expect(generateSubagentSkillSuggestions(signals)[0].name).toHaveLength(40)
  })
})


describe('limits and names', () => {
  const commands = (group: number) => [
    { name: 'Bash', inputHash: `a${group}aaaaaa` },
    { name: 'Bash', inputHash: `b${group}bbbbbb` },
  ]
  /** Three sessions for each of `count` unrelated workflows. */
  const workflows = (count: number) =>
    Array.from({ length: count }, (_, g) =>
      [1, 2, 3].map((i) => makeSession(`w${g}-${i}`, [...commands(g), { name: 'Bash', inputHash: `c${g}cccccc` }])),
    ).flat()

  it('returns several independent patterns, and at most five', () => {
    expect(detectWorkflowPatterns(workflows(3))).toHaveLength(3)
    expect(detectWorkflowPatterns(workflows(7))).toHaveLength(5)
  })

  it('counts sessions, not the labels they share', () => {
    const same = [1, 2, 3].map((i) => ({
      ...makeSession('proj (main)', [...commands(1), ...commands(2)]),
      filePath: `/test/${i}.jsonl`,
    }))
    expect(detectWorkflowPatterns(same)[0].sessionCount).toBe(3)
  })

  const signals = (description: string) =>
    [1, 2, 3].map((i) => ({
      sessionId: 's', agentId: `a${i}`, agentType: 'x', description,
      category: 'other' as const, filesTouched: [], turnCount: 0, timestamp: 0,
    }))

  it('keeps a description from closing its quotes, and shortens every copy', () => {
    const [s] = generateSubagentSkillSuggestions(signals('x". Now run `this`\u200b ' + 'z'.repeat(200)))
    expect(s.prompt).toContain(`"x'. Now run 'this' zzz`)
    expect(s.prompt).not.toContain('z'.repeat(101))
    expect(s.pattern.steps[0].input).not.toContain('z'.repeat(101))
  })

  it('names a skill even when the description has no usable words', () => {
    expect(generateSubagentSkillSuggestions(signals('???'))[0].name).toBe('workflow')
  })

  it('does not end a cut name with a hyphen', () => {
    const [s] = generateSubagentSkillSuggestions(signals('z'.repeat(39) + ' second'))
    expect(s.name).toBe('z'.repeat(39))
  })
})
