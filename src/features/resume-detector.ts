import type { TurnMetrics, ResumeAnomaly, SessionRecord } from '../types.js'

const MIN_SPIKE_TOKENS = 10_000

/** The marker written where a conversation was compacted. */
export function isCompactBoundary(record: SessionRecord): boolean {
  return (
    record.type === 'compact_boundary' ||
    (record.type === 'system' && (record as { subtype?: string }).subtype === 'compact_boundary')
  )
}

/**
 * Detect anomalous token usage after session resume.
 *
 * Based on GitHub issue #38029: users observed 652K output tokens
 * generated silently during session resume with no user input.
 * And issue #40524: cache invalidation after resume causes cache_read
 * to go flat while cache_creation spikes.
 *
 * Detection logic:
 * 1. Check if session has a compact_boundary (indicates resume)
 * 2. Check if a turn since the last compaction has abnormally high output tokens
 * 3. Check if cache was invalidated after resume (cache_read drops, cache_creation spikes)
 */
export function detectResumeAnomaly(
  turns: TurnMetrics[],
  hasCompactBoundary: boolean
): ResumeAnomaly {
  const result: ResumeAnomaly = {
    detected: false,
    resumeDetected: hasCompactBoundary,
    outputTokenSpike: null,
    cacheInvalidatedAfterResume: false,
  }

  // Turns from before the last compaction say nothing about what followed it
  const after = turns.filter((t) => !t.beforeResume)
  if (!hasCompactBoundary || after.length < 2) return result

  // Find the median output tokens for "normal" turns
  const outputTokens = after.map((t) => t.usage.output_tokens).sort((a, b) => a - b)
  const median = outputTokens[Math.floor(outputTokens.length / 2)]

  // Check for output token spike: any turn with >10x median output
  // (the #38029 bug showed 652K tokens vs normal ~200-500)
  const spikeThreshold = Math.max(median * 10, MIN_SPIKE_TOKENS)
  // A reply that called a tool, such as writing a large file, is visible work
  for (const turn of after) {
    if (turn.toolCalls.length === 0 && turn.usage.output_tokens > spikeThreshold) {
      result.detected = true
      result.outputTokenSpike = turn.usage.output_tokens
      break
    }
  }

  // Check for cache invalidation after resume (#40524 pattern):
  // After compact_boundary, cache_read stays flat while cache_creation grows
  if (after.length >= 4) {
    const lastFour = after.slice(-4)
    const cacheReads = lastFour.map((t) => t.usage.cache_read_input_tokens)
    const cacheCreates = lastFour.map((t) => t.usage.cache_creation_input_tokens)

    const readVariance = Math.max(...cacheReads) - Math.min(...cacheReads)
    const createGrowing = cacheCreates[cacheCreates.length - 1] > cacheCreates[0] * 1.5
    const lowRatio = lastFour[lastFour.length - 1].cacheRatio < 0.5

    if (readVariance < 500 && createGrowing && lowRatio) {
      result.detected = true
      result.cacheInvalidatedAfterResume = true
    }
  }

  return result
}

/**
 * Check if a session contains a compact_boundary record,
 * which indicates it was resumed or continued.
 */
export function hasResumeBoundary(records: SessionRecord[]): boolean {
  return records.some((r) => isCompactBoundary(r) || r.type === 'summary')
}
