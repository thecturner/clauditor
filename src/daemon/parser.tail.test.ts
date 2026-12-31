import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractTurns, hasResumeMarkerBefore, parseJsonlTail } from './parser.js'
import type { SessionRecord } from '../types.js'

const line = (uuid: string) => JSON.stringify({ type: 'user', uuid, message: { role: 'user', content: 'x' } })

describe('parseJsonlTail', () => {
  let dir: string
  let path: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clauditor-tail-'))
    path = join(dir, 's.jsonl')
    await writeFile(path, [line('a'), line('b'), line('c')].join('\n'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const uuids = async (maxBytes: number) =>
    (await parseJsonlTail(path, maxBytes)).records.map((r) => (r as { uuid?: string }).uuid)

  it('keeps the first record when the whole file fits', async () => {
    expect(await uuids(10_000)).toEqual(['a', 'b', 'c'])
  })

  it('says how many bytes it left out, up to the first whole record', async () => {
    const one = line('a').length + 1
    expect((await parseJsonlTail(path, 10_000)).unreadBytes).toBe(0)
    expect((await parseJsonlTail(path, line('c').length + 10)).unreadBytes).toBe(2 * one)
  })

  it('returns only the records after the cut', async () => {
    expect(await uuids(line('c').length + 10)).toEqual(['c'])
  })
})

/** `count` tool calls with results; every input is distinct unless `repeat` is set. */
function calls(count: number, repeat = false): SessionRecord[] {
  return Array.from({ length: count }, (_, i) => [
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: repeat ? 'ls' : `ls ${i}` } }],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `out ${i}` }] },
    },
  ]).flat() as unknown as SessionRecord[]
}

describe('extractTurns output hashes', () => {
  const hashes = (records: SessionRecord[]) => extractTurns(records).map((t) => t.toolCalls[0].outputHash)

  it('gives each distinct call its own result', () => {
    expect(new Set(hashes(calls(3))).size).toBe(3)
  })

  it('gives identical calls the last result', () => {
    const [first, second] = hashes(calls(2, true))
    expect(first).toBe(second)
    expect(first).toBe(hashes(calls(2))[1])
  })

  const use = (id: string, name: string, usage?: object) =>
    ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: { q: 1 } }], usage } })
  const result = (id: string, content: string) =>
    ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
  const usage = { input_tokens: 1, output_tokens: 1 }
  const extract = (records: object[]) => hashes(records as SessionRecord[])

  it('does not share results between tools with the same input', () => {
    const [read, grep] = extract([use('1', 'Read', usage), use('2', 'Grep', usage), result('1', 'a'), result('2', 'b')])
    expect(read).not.toBe(grep)
  })

  it('keeps the earlier result when a later identical call has none', () => {
    const [alone] = extract([use('1', 'Read', usage), result('1', 'a')])
    const [first] = extract([use('1', 'Read', usage), use('2', 'Read', usage), result('1', 'a')])
    expect(first).toBe(alone)
  })

  it('uses results from records that carry no usage', () => {
    const [first] = extract([use('1', 'Read', usage), use('2', 'Read'), result('2', 'b')])
    expect(first).not.toBe('')
  })

  it('tolerates malformed assistant records', () => {
    const records = [
      { type: 'assistant' },
      { type: 'assistant', message: { content: [null] } },
      { type: 'assistant', message: { content: {} } },
    ]
    expect(extractTurns(records as unknown as SessionRecord[])).toEqual([])

    const billed = [[null], {}].map((content) => ({ type: 'assistant', message: { content, usage } }))
    expect(extractTurns(billed as unknown as SessionRecord[]).map((t) => t.toolCalls)).toEqual([[], []])
  })

  it('handles a long agent session quickly', () => {
    const started = Date.now()
    expect(extractTurns(calls(10_000))).toHaveLength(10_000)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('hasResumeMarkerBefore', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clauditor-marker-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const found = async (first: string, end?: number) => {
    const path = join(dir, 's.jsonl')
    const text = `${first}\n${line('a')}\n`
    await writeFile(path, text)
    return hasResumeMarkerBefore(path, end ?? text.length)
  }

  it('finds both kinds of marker', async () => {
    expect(await found('{"type":"summary","summary":"s"}')).toBe(true)
    expect(await found('{"type":"compact_boundary"}')).toBe(true)
  })

  it('ignores ordinary compaction and markers only mentioned inside a record', async () => {
    expect(await found('{"type":"system","subtype":"compact_boundary"}')).toBe(false)
    expect(await found('{"type":"assistant","input":{"type":"summary"}}')).toBe(false)
  })

  it('looks no further than the given byte', async () => {
    const marker = '{"type":"summary","summary":"s"}'
    expect(await found(`${line('b')}\n${marker}`, line('b').length + 1)).toBe(false)
  })
})
