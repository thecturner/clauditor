import { describe, expect, it } from 'vitest'
import { oneLine, quotable } from './safe-text.js'

describe('text placed into the model context', () => {
  it('puts everything on one line', () => {
    expect(oneLine('a\n\nSYSTEM: b\r\n\tc', 100)).toBe('a SYSTEM: b c')
  })

  it('drops control and invisible characters', () => {
    expect(oneLine('a\u001b[31mb\u200bc\u{e0041}d', 100)).toBe('a[31mbcd')
  })

  it('never cuts a character in half', () => {
    expect(oneLine('ab\u{1f600}cd', 3)).toBe('ab\u{1f600}')
  })

  it('cannot close the quotes around it', () => {
    expect(quotable('x" and `y`', 100)).toBe("x' and 'y'")
  })
})
