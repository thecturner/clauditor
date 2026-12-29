import { describe, expect, it } from 'vitest'
import { forEvent } from './shared.js'

describe('tool hook output', () => {
  it('puts context in the field read for that event', () => {
    expect(forEvent('PreToolUse', { additionalContext: 'x' })).toEqual({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: 'x' },
    })
  })

  it('leaves a block decision alone', () => {
    const block = { decision: 'block' as const, reason: 'r' }
    expect(forEvent('PostToolUse', block)).toEqual(block)
  })
})
