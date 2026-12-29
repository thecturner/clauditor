import { readdir, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

export interface Transcript {
  path: string
  project: string
  mtimeMs: number
  size: number
}

/**
 * List session transcripts modified within `maxAgeMs`, newest first. Only
 * stats files, so it never reads the history. Subagent transcripts are not
 * sessions and are skipped.
 */
export async function listRecentTranscripts(projectsDir: string, maxAgeMs: number): Promise<Transcript[]> {
  const cutoff = Date.now() - maxAgeMs
  const recent: Transcript[] = []

  async function walk(dir: string, project: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(ignoreMissing(dir, []))
    for (const entry of entries) {
      const path = resolve(dir, entry.name)
      // Projects can be symlinked in. Only the top level follows links, to avoid loops
      const linked = entry.isSymbolicLink() && !project &&
        (await stat(path).catch(ignoreMissing(path, null)))?.isDirectory()
      if (entry.isDirectory() || linked) {
        if (entry.name !== 'subagents') await walk(path, project || entry.name)
      } else if (entry.name.endsWith('.jsonl')) {
        const info = await stat(path).catch(ignoreMissing(path, null))
        // A named pipe with this name would block the reader forever
        if (info?.isFile() && info.mtimeMs > cutoff) {
          recent.push({ path, project, mtimeMs: info.mtimeMs, size: info.size })
        }
      }
    }
  }

  await walk(projectsDir, '')
  return recent.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** Newest transcripts that fit the limits. A file too big for what is left is passed over. */
export function selectWithinBudget(
  transcripts: Transcript[],
  { maxFiles, maxBytes }: { maxFiles: number; maxBytes: number },
): Transcript[] {
  const selected: Transcript[] = []
  let bytes = 0
  for (const transcript of transcripts) {
    if (selected.length >= maxFiles) break
    if (bytes + transcript.size > maxBytes) continue
    selected.push(transcript)
    bytes += transcript.size
  }
  return selected
}

/** Up to `perProject` of the newest transcripts in each project, `total` overall. */
export function newestPerProject(
  transcripts: Transcript[],
  { perProject, total }: { perProject: number; total: number },
): Transcript[] {
  const counts = new Map<string, number>()
  return transcripts
    .filter(({ project }) => {
      const count = (counts.get(project) ?? 0) + 1
      counts.set(project, count)
      return count <= perProject
    })
    .slice(0, total)
}

/** A missing path is normal. Anything else is reported, and the caller carries on. */
export function reportReadError(err: unknown, path: string): void {
  const { code, message } = err as NodeJS.ErrnoException
  if (code !== 'ENOENT') process.stderr.write(`clauditor: skipped history at ${path}: ${message}\n`)
}

function ignoreMissing<T>(path: string, fallback: T) {
  return (err: unknown): T => {
    reportReadError(err, path)
    return fallback
  }
}
