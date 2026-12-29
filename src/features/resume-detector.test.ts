import { describe, it, expect } from 'vitest'
import { detectResumeAnomaly, hasResumeBoundary, isCompactBoundary } from './resume-detector.js'
import type { TurnMetrics, TokenUsage } from '../types.js'

function makeTurn(overrides: Partial<TurnMetrics> & { usage: TokenUsage }): TurnMetrics {
  return {
    turnIndex: 0,
    timestamp: new Date().toISOString(),
    cacheRatio: 0.9,
    toolCalls: [],
    ...overrides,
  }
}

describe('detectResumeAnomaly', () => {
  it('returns no anomaly for non-resumed sessions', () => {
    const turns = [
      makeTurn({ usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 5000 } }),
    ]
    const result = detectResumeAnomaly(turns, false)
    expect(result.detected).toBe(false)
    expect(result.resumeDetected).toBe(false)
  })

  it('detects output token spike after resume', () => {
    const turns = [
      makeTurn({ usage: { input_tokens: 100, output_tokens: 300, cache_creation_input_tokens: 1000, cache_read_input_tokens: 50000 } }),
      makeTurn({ usage: { input_tokens: 100, output_tokens: 250, cache_creation_input_tokens: 500, cache_read_input_tokens: 50000 } }),
      makeTurn({ usage: { input_tokens: 100, output_tokens: 652000, cache_creation_input_tokens: 500, cache_read_input_tokens: 50000 } }),
      makeTurn({ usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 500, cache_read_input_tokens: 50000 } }),
    ]
    const result = detectResumeAnomaly(turns, true)
    expect(result.detected).toBe(true)
    expect(result.outputTokenSpike).toBe(652000)
  })

  it('detects cache invalidation after resume', () => {
    const turns = [
      makeTurn({ cacheRatio: 0.3, usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 5000, cache_read_input_tokens: 1000 } }),
      makeTurn({ cacheRatio: 0.2, usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 8000, cache_read_input_tokens: 1000 } }),
      makeTurn({ cacheRatio: 0.15, usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 10000, cache_read_input_tokens: 1000 } }),
      makeTurn({ cacheRatio: 0.1, usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 12000, cache_read_input_tokens: 1000 } }),
    ]
    const result = detectResumeAnomaly(turns, true)
    expect(result.detected).toBe(true)
    expect(result.cacheInvalidatedAfterResume).toBe(true)
  })

  it('does not flag normal resumed sessions', () => {
    const turns = [
      makeTurn({ usage: { input_tokens: 100, output_tokens: 300, cache_creation_input_tokens: 1000, cache_read_input_tokens: 50000 } }),
      makeTurn({ usage: { input_tokens: 100, output_tokens: 250, cache_creation_input_tokens: 500, cache_read_input_tokens: 55000 } }),
      makeTurn({ usage: { input_tokens: 100, output_tokens: 200, cache_creation_input_tokens: 500, cache_read_input_tokens: 58000 } }),
      makeTurn({ usage: { input_tokens: 100, output_tokens: 280, cache_creation_input_tokens: 500, cache_read_input_tokens: 60000 } }),
    ]
    const result = detectResumeAnomaly(turns, true)
    expect(result.detected).toBe(false)
    expect(result.resumeDetected).toBe(true)
  })
})

describe('compaction', () => {
  const turn = (output_tokens: number, beforeResume?: boolean) => ({
    turnIndex: 0, timestamp: '', cacheRatio: 1, toolCalls: [], beforeResume,
    usage: { input_tokens: 1, output_tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  })

  it('recognizes the current marker and both older ones', () => {
    const marker = { type: 'system', subtype: 'compact_boundary' }
    expect(isCompactBoundary(marker)).toBe(true)
    expect(isCompactBoundary({ type: 'compact_boundary' })).toBe(true)
    expect(isCompactBoundary({ type: 'system' })).toBe(false)
    expect(hasResumeBoundary([marker])).toBe(true)
    expect(hasResumeBoundary([{ type: 'summary' } as never])).toBe(true)
  })

  it('needs more than 10k tokens to call a turn a spike', () => {
    const quiet = [turn(10), turn(10), turn(10)]
    expect(detectResumeAnomaly([...quiet, turn(10_000)], true).outputTokenSpike).toBeNull()
    expect(detectResumeAnomaly([...quiet, turn(10_001)], true).outputTokenSpike).toBe(10_001)
  })

  it('judges only the turns since the last compaction', () => {
    const turns = [turn(200_000, true), turn(10), turn(10)]
    expect(detectResumeAnomaly(turns, true).detected).toBe(false)
  })
})

describe('what counts after a compaction', () => {
  const turn = (output_tokens: number, over: object = {}) => ({
    turnIndex: 0, timestamp: '', cacheRatio: 1, toolCalls: [] as never[],
    usage: { input_tokens: 1, output_tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    ...over,
  })

  it('does not call a large reply that wrote a file a spike', () => {
    const write = turn(50_000, { toolCalls: [{ name: 'Write', inputHash: 'h', outputHash: '' }] })
    expect(detectResumeAnomaly([turn(10), turn(10), write], true).detected).toBe(false)
  })

  it('takes the median only from turns after the compaction', () => {
    const old = turn(100_000, { beforeResume: true })
    const turns = [old, old, old, turn(10), turn(10), turn(20_000)]
    expect(detectResumeAnomaly(turns, true).outputTokenSpike).toBe(20_000)
  })

  it('needs four turns after the compaction to judge the cache', () => {
    const stale = (created: number, beforeResume?: boolean) => turn(10, {
      beforeResume, cacheRatio: 0.1,
      usage: { input_tokens: 1, output_tokens: 10, cache_creation_input_tokens: created, cache_read_input_tokens: 100 },
    })
    const turns = [stale(1000, true), stale(2000, true), stale(3000), stale(4000)]
    expect(detectResumeAnomaly(turns, true).cacheInvalidatedAfterResume).toBe(false)
  })
})
