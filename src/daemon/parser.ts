import { isCompactBoundary } from '../features/resume-detector.js'
import { oneLine } from '../features/safe-text.js'
import { scrubSecrets } from '../features/secret-scrubber.js'
import { createHash } from 'node:crypto'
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
 * Parse only the last `maxBytes` of a transcript, so the cost does not grow with the file.
 */
export async function parseJsonlTail(filePath: string, maxBytes: number): Promise<SessionRecord[]> {
  const handle = await open(filePath, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, size - maxBytes)
    const buffer = Buffer.alloc(size - start)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start)
    const lines = buffer.toString('utf-8', 0, bytesRead).split('\n')
    // Starting mid-file, the first line is almost always cut off
    if (start > 0) lines.shift()
    return lines.map(parseJsonlLine).filter((record): record is SessionRecord => Boolean(record))
  } finally {
    await handle.close()
  }
}

// The current marker and the two older ones
const BOUNDARY_TEXTS = ['"subtype":"compact_boundary"', '"type":"compact_boundary"', '"type":"summary"']
// Room for a marker that starts just before `end`
const BOUNDARY_OVERLAP = 64
const SEARCH_CHUNK_BYTES = 1024 * 1024

/**
 * Whether a compaction marker starts before byte `end`. Searches backwards in
 * small chunks, so memory stays flat however large the file is.
 */
export async function hasCompactBoundaryBefore(
  filePath: string,
  end: number,
  chunkBytes = SEARCH_CHUNK_BYTES,
): Promise<boolean> {
  const handle = await open(filePath, 'r')
  try {
    // Each chunk overlaps the next, so a marker across the join is still found
    const buffer = Buffer.alloc(chunkBytes + BOUNDARY_OVERLAP)
    for (let start = end; start > 0; ) {
      start = Math.max(0, start - chunkBytes)
      const length = Math.min(buffer.length, end + BOUNDARY_OVERLAP - start)
      const { bytesRead } = await handle.read(buffer, 0, length, start)
      const chunk = buffer.subarray(0, bytesRead)
      // The overlap is read only to complete a marker that starts before `end`
      const startsBefore = (text: string) => {
        const at = chunk.indexOf(text)
        return at !== -1 && start + at < end
      }
      if (BOUNDARY_TEXTS.some(startsBefore)) return true
    }
    return false
  } finally {
    await handle.close()
  }
}

/**
 * A transcript can store one reply as several records, one per content block,
 * each repeating the reply's usage. Returns false for a repeat.
 */
export function isFirstOfReply(seen: Set<string>, record: { message?: unknown }): boolean {
  const id = (record.message as { id?: unknown } | undefined)?.id
  if (typeof id !== 'string') return true
  if (seen.has(id)) return false
  seen.add(id)
  return true
}

/** Join the records of each reply into one, keeping the first one's place. */
export function mergeReplies(records: AssistantRecord[]): AssistantRecord[] {
  const byId = new Map<string, AssistantRecord>()
  const merged: AssistantRecord[] = []
  for (const record of records) {
    const id = (record.message as { id?: string } | undefined)?.id
    const earlier = id ? byId.get(id) : undefined
    if (!earlier) {
      const copy = { ...record, message: { ...record.message } }
      if (id) byId.set(id, copy)
      merged.push(copy)
      continue
    }
    const blocks = (content: unknown) => (Array.isArray(content) ? content : [])
    earlier.message.content = [...blocks(earlier.message.content), ...blocks(record.message.content)]
    earlier.message.usage = record.message.usage ?? earlier.message.usage
  }
  return merged
}

/**
 * Extract turn metrics from a sequence of records.
 * A "turn" is defined as a user message followed by an assistant response.
 */
export function extractTurns(records: SessionRecord[]): TurnMetrics[] {
  const turns: TurnMetrics[] = []
  let turnIndex = 0

  const replies = mergeReplies(records.filter((r): r is AssistantRecord => r.type === 'assistant'))
  const replyById = new Map(replies.map((r) => [(r.message as { id?: string })?.id, r]))
  const seenReplies = new Set<string>()

  for (const record of records) {
    if (isCompactBoundary(record)) {
      for (const turn of turns) turn.beforeResume = true
      continue
    }
    if (record.type !== 'assistant') continue
    if (!isFirstOfReply(seenReplies, record as AssistantRecord)) continue
    const id = ((record as AssistantRecord).message as { id?: string })?.id
    const assistant = (id && replyById.get(id)) || (record as AssistantRecord)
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
  for (const record of records) {
    if (record.type !== 'assistant') continue
    const content = (record as AssistantRecord).message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type !== 'tool_use' || !block.id) continue
      const result = toolResultMap.get(block.id)
      if (result) outputHashes.set(`${block.name}:${hashValue(block.input)}`, hashValue(result))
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
      // First line only. Scrub before cutting, so a cut cannot hide part of a secret
      return oneLine(scrubSecrets(cmd.split('\n')[0]).scrubbed, 60)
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
