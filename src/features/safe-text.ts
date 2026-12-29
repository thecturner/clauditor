/**
 * Text taken from transcripts, tool output or a server is data, not instructions.
 * Make it a single short line with no control or invisible characters before it
 * goes into the model's context.
 */
export function oneLine(text: unknown, max: number): string {
  const clean = String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\p{C}/gu, '')
    .trim()
  // By code point, so a cut never splits a character in two
  return Array.from(clean).slice(0, max).join('')
}

/** `oneLine`, for text placed inside quotes or backticks. */
export function quotable(text: unknown, max: number): string {
  return oneLine(text, max).replace(/["`]/g, "'")
}
