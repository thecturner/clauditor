import { hasResumeBoundary } from '../features/resume-detector.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, open } from 'node:fs/promises'
import type {
  SessionRecord,
  UserRecord,
  AssistantRecord,
  TokenUsage,
  TurnMetrics,
  ToolCallSummary,
} from '../types.js'

/**
 * Parse a single JSONL line into a typed record.
 * Returns null for unparseable or irrelevant lines.
 *
 * Real Claude Code JSONL files contain these record types:
 * - user, assistant: conversation messages
 * - system: system-level records
 * - queue-operation: internal queue ops
 * - attachment: file attachments
 * - summary, compact_boundary: compaction markers
 *
 * Tool results are embedded inside user messages as content blocks,
 * not as top-level records.
 */
export function parseJsonlLine(line: string): SessionRecord | null {
  const trimmed = line.trim()
  if (!trimmed) return null

  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed.type) return null

    switch (parsed.type) {
      case 'user':
      case 'assistant':
      case 'system':
      case 'summary':
      case 'compact_boundary':
        return parsed as SessionRecord
      default:
        // Accept any record with a type field — future-proof
        return parsed as SessionRecord
    }
  } catch {
    return null
  }
}

/**
 * Parse an entire JSONL file into an array of records.
 */
export async function parseJsonlFile(filePath: string): Promise<SessionRecord[]> {
  const content = await readFile(filePath, 'utf-8')
  const lines = content.split('\n')
  const records: SessionRecord[] = []

  for (const line of lines) {
    const record = parseJsonlLine(line)
    if (record) {
      records.push(record)
    }
  }

  return records
}

const MAX_READ_BYTES = 512 * 1024 * 1024
/** A marker record is small. Longer lines are passed over rather than held. */
const MAX_MARKER_BYTES = 16 * 1024 * 1024

/**
 * Parse everything from byte `offset`, and report how far the records go. A half
 * written last line is left for the next read.
 */
export async function readJsonlFrom(
  filePath: string,
  offset: number,
): Promise<{ records: SessionRecord[]; end: number }> {
  const handle = await open(filePath, 'r')
  try {
    const { size } = await handle.stat()
    // Past this the text cannot be held in one string, and past 2 GB the read aborts the process
    if (size - offset > MAX_READ_BYTES) throw new Error('too large to read')
    const buffer = Buffer.alloc(Math.max(0, size - offset))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
    const data = buffer.subarray(0, bytesRead)
    const lastLine = data.lastIndexOf('\n') + 1
    const complete = parseJsonlLine(data.toString('utf-8', lastLine))
    const used = complete ? data.length : lastLine
    const records = data
      .toString('utf-8', 0, used)
      .split('\n')
      .map(parseJsonlLine)
      .filter((record): record is SessionRecord => Boolean(record))
    return { records, end: offset + used }
  } finally {
    await handle.close()
  }
}

/**
 * Parse only the last `maxBytes` of a transcript, so the cost does not grow with
 * the file. `unreadBytes` is how much of the start was left out, including the
 * record the cut went through.
 */
export async function parseJsonlTail(
  filePath: string,
  maxBytes: number,
): Promise<{ records: SessionRecord[]; unreadBytes: number }> {
  const handle = await open(filePath, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, size - maxBytes)
    const buffer = Buffer.alloc(size - start)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
    const data = buffer.subarray(0, bytesRead)
    // Starting mid-file, the first line is almost always cut off
    const skipped = start > 0 ? data.indexOf('\n') + 1 || data.length : 0
    const records = data
      .toString('utf-8', skipped)
      .split('\n')
      .map(parseJsonlLine)
      .filter((record): record is SessionRecord => Boolean(record))
    return { records, unreadBytes: start + skipped }
  } finally {
    await handle.close()
  }
}

/**
 * Whether a resume marker is recorded in the first `end` bytes. Reads one line at
 * a time, so memory does not grow with the file. Lines end at a newline byte only:
 * JSON may hold other line separators inside a string.
 */
export async function hasResumeMarkerBefore(filePath: string, end: number): Promise<boolean> {
  let parts: Buffer[] = []
  let length = 0

  // A line over the cap is kept only in part, so it does not parse
  const isMarker = () => {
    const line = Buffer.concat(parts)
    // Parse only the lines that can be a marker
    if (!line.includes('"summary"') && !line.includes('"compact_boundary"')) return false
    const record = parseJsonlLine(line.toString('utf-8'))
    return record !== null && hasResumeBoundary([record])
  }
  const keep = (part: Buffer) => {
    length += part.length
    if (length <= MAX_MARKER_BYTES) parts.push(part)
  }

  for await (const chunk of createReadStream(filePath, { end: end - 1 }) as AsyncIterable<Buffer>) {
    let from = 0
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, from)) {
      keep(chunk.subarray(from, newline))
      if (isMarker()) return true
      parts = []
      length = 0
      from = newline + 1
    }
    keep(chunk.subarray(from))
  }
  return isMarker()
}

/**
 * Extract turn metrics from a sequence of records.
 * A "turn" is defined as a user message followed by an assistant response.
 */
export function extractTurns(records: SessionRecord[]): TurnMetrics[] {
  const turns: TurnMetrics[] = []
  let turnIndex = 0

  for (const record of records) {
    if (record.type !== 'assistant') continue
    const assistant = record as AssistantRecord
    if (!assistant.message?.usage) continue

    const usage = normalizeUsage(assistant.message.usage)
    const totalInput =
      usage.input_tokens +
      usage.cache_creation_input_tokens +
      usage.cache_read_input_tokens

    const cacheRatio = totalInput > 0 ? usage.cache_read_input_tokens / totalInput : 0

    const content = Array.isArray(assistant.message.content) ? assistant.message.content : []
    const toolCalls: ToolCallSummary[] = content
      .filter((block) => block?.type === 'tool_use')
      .map((block) => ({
        name: block.name || 'unknown',
        inputHash: hashValue(block.input),
        outputHash: '', // filled in when tool_result is matched
        inputLabel: extractInputLabel(block.name || '', block.input),
      }))

    turns.push({
      turnIndex: turnIndex++,
      timestamp: assistant.timestamp,
      usage,
      cacheRatio,
      toolCalls,
    })
  }

  // Match tool results to tool calls for output hashes.
  // In real Claude Code JSONL files, tool results are embedded as content
  // blocks inside user messages (type: "tool_result" with tool_use_id),
  // not as top-level records.
  const toolResultMap = new Map<string, string>()

  for (const record of records) {
    // Check top-level tool_result records (spec format)
    if (record.type === 'tool_result' && 'toolUseId' in record) {
      const tr = record as { toolUseId: string; content: string }
      toolResultMap.set(tr.toolUseId, tr.content)
    }

    // Check user messages for embedded tool_result content blocks (real format)
    if (record.type === 'user') {
      const userMsg = record as UserRecord
      const content = userMsg.message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (
            block &&
            typeof block === 'object' &&
            'type' in block &&
            (block as Record<string, unknown>).type === 'tool_result'
          ) {
            const toolBlock = block as Record<string, unknown>
            const toolUseId = toolBlock.tool_use_id as string
            const resultContent = toolBlock.content
            if (toolUseId && resultContent) {
              const resultStr =
                typeof resultContent === 'string'
                  ? resultContent
                  : JSON.stringify(resultContent)
              toolResultMap.set(toolUseId, resultStr)
            }
          }
        }
      }
    }
  }

  // Identical calls share one output hash: the last one that has a result wins.
  // Built in one pass, so the cost stays linear in the number of calls.
  const outputHashes = new Map<string, string>()
  // Each result is hashed once, however many calls share its id
  const resultHashes = new Map<string, string>()
  for (const record of records) {
    if (record.type !== 'assistant') continue
    const content = (record as AssistantRecord).message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type !== 'tool_use' || !block.id) continue
      const result = toolResultMap.get(block.id)
      if (!result) continue
      const resultHash = resultHashes.get(block.id) ?? hashValue(result)
      resultHashes.set(block.id, resultHash)
      outputHashes.set(`${block.name}:${hashValue(block.input)}`, resultHash)
    }
  }

  for (const turn of turns) {
    for (const call of turn.toolCalls) {
      call.outputHash = outputHashes.get(`${call.name}:${call.inputHash}`) ?? ''
    }
  }

  return turns
}

/**
 * Aggregate total token usage across all turns.
 */
export function aggregateUsage(turns: TurnMetrics[]): TokenUsage {
  return turns.reduce(
    (acc, turn) => ({
      input_tokens: acc.input_tokens + turn.usage.input_tokens,
      output_tokens: acc.output_tokens + turn.usage.output_tokens,
      cache_creation_input_tokens:
        acc.cache_creation_input_tokens + turn.usage.cache_creation_input_tokens,
      cache_read_input_tokens:
        acc.cache_read_input_tokens + turn.usage.cache_read_input_tokens,
    }),
    {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    }
  )
}

/**
 * Extract the model ID from assistant records.
 * Uses the most recent assistant record's model field.
 */
export function extractModel(records: SessionRecord[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]
    if (record.type === 'assistant') {
      const assistant = record as AssistantRecord
      if (assistant.message?.model) {
        return assistant.message.model
      }
    }
  }
  return null
}

/**
 * Extract Claude Code version from session records.
 * Reads from user records which have a `version` field.
 */
export function extractVersion(records: SessionRecord[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]
    if (record.type === 'user' && 'version' in record) {
      const version = (record as { version?: string }).version
      if (version) return version
    }
  }
  return null
}

/**
 * Known buggy Claude Code version range: 2.1.69 - 2.1.89
 * These versions have a prompt caching bug (deferred tools break cache prefix matching)
 * that causes 10-20x token consumption. Fixed in v2.1.90+.
 */
export function isBuggyCacheVersion(version: string): boolean {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!match) return false
  const [, major, minor, patch] = match.map(Number)
  if (major !== 2 || minor !== 1) return false
  return patch >= 69 && patch <= 89
}

export interface SessionContext {
  cwd: string | null
  gitBranch: string | null
  projectName: string | null
  firstUserMessage: string | null
}

/**
 * Extract human-readable session context from user records.
 * Pulls the working directory and git branch from the most recent
 * user record that has them.
 */
export function extractSessionContext(records: SessionRecord[]): SessionContext {
  let cwd: string | null = null
  let gitBranch: string | null = null

  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i]
    if (record.type === 'user') {
      const user = record as UserRecord
      if (!cwd && user.cwd) cwd = user.cwd
      if (!gitBranch && user.gitBranch) gitBranch = user.gitBranch
      if (cwd && gitBranch) break
    }
  }

  // Derive a short project name from the cwd
  // Works on both Unix (/) and Windows (\) paths
  const projectName = cwd ? cwd.split(/[/\\]/).filter(Boolean).pop() ?? null : null

  // Extract first user message — useful for subagent labeling
  let firstUserMessage: string | null = null
  for (const record of records) {
    if (record.type === 'user') {
      const user = record as UserRecord
      const content = user.message?.content
      if (typeof content === 'string' && content.trim()) {
        firstUserMessage = content.trim()
        break
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block && typeof block === 'object' && 'type' in block) {
            const b = block as Record<string, unknown>
            if (b.type === 'text' && typeof b.text === 'string') {
              firstUserMessage = (b.text as string).trim()
              break
            }
          }
        }
        if (firstUserMessage) break
      }
    }
  }

  return { cwd, gitBranch, projectName, firstUserMessage }
}

/**
 * Extract a short readable label from a tool call input.
 */
function extractInputLabel(toolName: string, input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const obj = input as Record<string, unknown>

  switch (toolName) {
    case 'Bash': {
      const cmd = typeof obj.command === 'string' ? obj.command : ''
      // Take first line, truncate to 60 chars
      return cmd.split('\n')[0].trim().slice(0, 60)
    }
    case 'Read':
    case 'Edit':
    case 'Write': {
      const fp = typeof obj.file_path === 'string' ? obj.file_path : ''
      return fp.split(/[/\\]/).pop() || ''
    }
    default:
      return ''
  }
}

function normalizeUsage(usage: Partial<TokenUsage>): TokenUsage {
  return {
    input_tokens: usage.input_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
  }
}

function hashValue(value: unknown): string {
  const str = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return createHash('sha256').update(str).digest('hex').slice(0, 16)
}
