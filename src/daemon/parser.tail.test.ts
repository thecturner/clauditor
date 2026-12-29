import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractTurns, hasCompactBoundaryBefore, parseJsonlTail } from './parser.js'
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
    (await parseJsonlTail(path, maxBytes)).map((r) => (r as { uuid?: string }).uuid)

  it('keeps the first record when the whole file fits', async () => {
    expect(await uuids(10_000)).toEqual(['a', 'b', 'c'])
  })

  it('drops the record cut off at the start of the tail', async () => {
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
    expect(extract([use('1', 'Read', usage)])[0]).toBe('')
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

describe('compaction markers', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clauditor-marker-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const marker = '{"type":"system","subtype":"compact_boundary"}\n'

  it('finds a marker that straddles two chunks, and only before the given byte', async () => {
    const path = join(dir, 's.jsonl')
    const text = 'x'.repeat(100) + '\n' + marker + 'y'.repeat(100)
    await writeFile(path, text)
    for (let chunk = 1; chunk <= 70; chunk += 3) {
      expect(await hasCompactBoundaryBefore(path, text.length, chunk)).toBe(true)
    }
    expect(await hasCompactBoundaryBefore(path, 100, 16)).toBe(false)
  })

  it('marks the turns that came before the last compaction', () => {
    const reply = { type: 'assistant', message: { content: [], usage: { output_tokens: 1 } } }
    const records = [reply, { type: 'system', subtype: 'compact_boundary' }, reply]
    const marked = extractTurns(records as unknown as SessionRecord[]).map((t) => Boolean(t.beforeResume))
    expect(marked).toEqual([true, false])
  })
})

describe('a reply stored as several records', () => {
  const part = (id: string, block: object, output = 100) => ({
    type: 'assistant',
    message: { id, role: 'assistant', content: [block], usage: { input_tokens: 1, output_tokens: output } },
  })
  const tool = (id: string, name: string) => ({ type: 'tool_use', id, name, input: {} })

  it('counts as one turn, with usage once and every tool call', () => {
    const turns = extractTurns([
      part('m1', { type: 'text', text: 'hi' }),
      part('m1', tool('t1', 'Read')),
      part('m1', tool('t2', 'Edit')),
      part('m2', tool('t3', 'Bash')),
    ] as never)
    expect(turns.map((t) => t.usage.output_tokens)).toEqual([100, 100])
    expect(turns[0].toolCalls.map((c) => c.name)).toEqual(['Read', 'Edit'])
  })

  it('marks every turn before a compaction', () => {
    const turns = extractTurns([
      part('m1', tool('t1', 'Read')),
      part('m2', tool('t2', 'Read')),
      { type: 'system', subtype: 'compact_boundary' },
      part('m3', tool('t3', 'Read')),
    ] as never)
    expect(turns.map((t) => Boolean(t.beforeResume))).toEqual([true, true, false])
  })
})
