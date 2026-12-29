import { readdir, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

export interface TranscriptLimits {
  maxAgeMs: number
  maxFiles: number
  maxBytes: number
}

export interface Transcript {
  path: string
  mtimeMs: number
  size: number
}

/**
 * List the most recently modified session transcripts, newest first, within
 * the given limits. Only stats files, so the cost does not grow with the size
 * of the history. Subagent transcripts are not sessions and are skipped.
 */
export async function listRecentTranscripts(
  projectsDir: string,
  { maxAgeMs, maxFiles, maxBytes }: TranscriptLimits,
): Promise<Transcript[]> {
  const cutoff = Date.now() - maxAgeMs
  const recent: Transcript[] = []

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'subagents') await walk(path)
      } else if (entry.name.endsWith('.jsonl')) {
        const info = await stat(path).catch(() => null)
        if (info && info.mtimeMs > cutoff) {
          recent.push({ path, mtimeMs: info.mtimeMs, size: info.size })
        }
      }
    }
  }

  await walk(projectsDir)
  recent.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const selected: Transcript[] = []
  let bytes = 0
  for (const transcript of recent) {
    if (selected.length >= maxFiles) break
    if (bytes + transcript.size > maxBytes) continue
    selected.push(transcript)
    bytes += transcript.size
  }
  return selected
}
