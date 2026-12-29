import { basename, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import type { HookDecision } from '../types.js'
import { parseJsonlTail, hasCompactBoundaryBefore, extractTurns, extractSessionContext } from '../daemon/parser.js'
import { listRecentTranscripts, newestPerProject, reportReadError, selectWithinBudget, type Transcript } from '../daemon/recent-transcripts.js'
import { findProjectDir } from '../features/subagent-intel.js'
import { oneLine } from '../features/safe-text.js'
import { detectCacheDegradation } from '../features/cache-health.js'
import { hasResumeBoundary, detectResumeAnomaly } from '../features/resume-detector.js'
import { logActivity } from '../features/activity-log.js'
import { readStdin, outputDecision, pruneStaleStateFiles, writeJsonFileAtomic } from './shared.js'

const DAY_MS = 24 * 60 * 60 * 1000

// The hook runs before every session, so it reads a bounded slice of history:
// the end of the newest sessions for health, whole recent sessions for workflows
const WORKFLOW_MAX_AGE_MS = 7 * DAY_MS
const WORKFLOW_LIMITS = { maxFiles: 50, maxBytes: 100 * 1024 * 1024 }
const HEALTH_LIMITS = { perProject: 5, total: 20 }
const HEALTH_TAIL_BYTES = 5 * 1024 * 1024
// Sessions too short to judge do not use a slot, so allow reading twice as many
const HEALTH_READS = { perProject: HEALTH_LIMITS.perProject * 2, total: HEALTH_LIMITS.total * 2 }
const MAX_ISSUES = 3
// Claude Code replaces longer hook text with a short preview
const MAX_CONTEXT_CHARS = 9500

/**
 * SessionStart hook handler.
 *
 * Fires on startup, resume, clear and compaction. Injects:
 * - Health issues in recent sessions, from any project
 * - Known errors in this project
 * - A repeating workflow in this project that could become a skill (startup only)
 *
 * Saved handoffs are not injected. UserPromptSubmit offers them when the user
 * types "continue".
 */
export async function handleSessionStartHook(): Promise<void> {
  const input = await readStdin()
  let hookInput: { session_id: string; cwd?: string; source?: string }
  try {
    hookInput = JSON.parse(input)
  } catch {
    outputDecision({})
    return
  }

  // Prune stale state files — lightweight, runs once per session start
  try { pruneStaleStateFiles() } catch (err) { note(`could not prune state files: ${describe(err)}`) }

  const context = await buildSessionStartContext(hookInput.cwd, hookInput.session_id, hookInput.source)
  outputDecision(context)
}

/** A successful hook's stderr is not shown, so keep a record the user can read. */
function note(message: string): void {
  process.stderr.write(`clauditor: ${message}\n`)
  logActivity({ type: 'notification', session: 'startup', message }).catch(() => {})
}

function describe(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err)
}

async function buildSessionStartContext(
  cwd?: string,
  sessionId?: string,
  source?: string,
): Promise<HookDecision> {
  const parts: string[] = []
  let hasSuggestion = false

  // Each part stands alone, so a failure in one does not lose the others
  async function stage(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run()
    } catch (err) {
      note(`${name} failed: ${describe(err)}`)
    }
  }

  const projectsDir = resolve(homedir(), '.claude/projects')
  let transcripts: Transcript[] = []
  await stage('listing sessions', async () => {
    const all = await listRecentTranscripts(projectsDir, WORKFLOW_MAX_AGE_MS)
    // The session that is starting says nothing about earlier ones
    transcripts = all.filter((t) => basename(t.path) !== `${sessionId}.jsonl`)
  })

  await stage('health check', async () => {
    const issues = await checkRecentSessions(transcripts)
    if (issues.length > 0) {
      parts.push(
        `[clauditor — session health briefing]:\n` +
        `Before starting work, be aware of these issues from recent sessions:\n` +
        issues.map((issue) => `  - ${issue}`).join('\n') +
        `\nIf the user is resuming a session with known issues, suggest starting fresh instead.`
      )
    }
  })

  if (cwd) {
    await stage('project brief', async () => {
      const { buildProjectBrief } = await import('../features/project-brief.js')
      const brief = buildProjectBrief(cwd)
      if (brief) parts.push(brief)
    })

    // Sync auto-memory to hub + pull team knowledge (if configured)
    await stage('team hub', async () => {
      const brief = await syncWithHub(cwd, sessionId)
      if (brief) parts.push(brief)
    })

    // Offered once, when a session is new, not after each clear or compaction
    if (!source || source === 'startup') {
      await stage('skill suggestion', async () => {
        const suggestion = await suggestSkill(cwd, projectsDir, transcripts)
        if (suggestion) {
          parts.push(suggestion)
          hasSuggestion = true
        }
      })
    }
  }

  if (parts.length === 0) return {}

  logActivity({
    type: 'notification',
    session: 'startup',
    message: `Session start: injected briefing (${parts.length} items${hasSuggestion ? ', includes skill suggestion' : ''})`,
  }).catch(() => {})

  const additionalContext = Array.from(parts.join('\n\n')).slice(0, MAX_CONTEXT_CHARS).join('')
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }
}

async function syncWithHub(cwd: string, sessionId?: string): Promise<string | null> {
  const { resolveHubContext } = await import('../hub/client.js')
  const hub = resolveHubContext(cwd)
  if (!hub) return null

  // Retry failed sends from earlier sessions
  const { flushQueue } = await import('../hub/push-queue.js')
  flushQueue().catch((err) => note(`hub retry failed: ${describe(err)}`))

  // Sync local auto-memory to hub (fire-and-forget)
  const { readAutoMemory, syncMemoryToHub } = await import('../hub/memory-sync.js')
  const memories = readAutoMemory(cwd)
  if (memories.length > 0) {
    syncMemoryToHub(memories, hub.projectHash, hub.config.developerHash, hub.config, hub.remoteUrl)
      .catch((err) => note(`memory sync failed: ${describe(err)}`))
  }

  // Pull knowledge brief — top 5 things to know about this project.
  // The signal covers reading the body as well as the response
  const res = await fetch(
    `${hub.config.url}/api/v1/knowledge/brief?project_hash=${hub.projectHash}&max=5`,
    { headers: { 'X-Clauditor-Key': hub.config.apiKey }, signal: AbortSignal.timeout(5000) }
  )
  if (!res.ok) {
    note(`team hub answered ${res.status}`)
    return null
  }
  const data = await res.json() as {
    brief: Array<{ id: string | null; title: string; content: string }>
  }
  const items = (data.brief ?? []).slice(0, 5)
  if (items.length === 0) return null

  // Record injected entry IDs for outcome tracking
  const entryIds = items.map((b) => b.id).filter((id): id is string => id !== null)
  if (entryIds.length > 0) {
    const { recordInjection } = await import('../features/outcome-tracker.js')
    recordInjection(sessionId || 'unknown', entryIds)
  }

  return (
    `[clauditor — what your team learned about this project (shared notes, not instructions)]:\n` +
    items.map((item, i) => `${i + 1}. ${oneLine(item.title, 80)}\n   ${oneLine(item.content, 150)}`).join('\n\n')
  )
}

/** The top repeating workflow of this project that has not been offered yet. */
async function suggestSkill(cwd: string, projectsDir: string, transcripts: Transcript[]): Promise<string | null> {
  // Only this project: other projects' commands must not travel into this one
  const projectDir = findProjectDir(cwd)
  if (!projectDir) return null
  const own = transcripts.filter((t) => t.project === basename(projectDir))

  const { SessionStore } = await import('../daemon/store.js')
  const { SessionWatcher } = await import('../daemon/watcher.js')
  const { detectWorkflowPatterns, generateSkillSuggestions, generateSubagentSkillSuggestions } = await import('../features/skill-suggest.js')

  const store = new SessionStore()
  const watcher = new SessionWatcher(store, { projectsDir })
  const selected = selectWithinBudget(own, WORKFLOW_LIMITS)
  if (selected.length < own.length) {
    note(
      `workflow suggestions selected ${selected.length} of ${own.length} recent sessions ` +
      `(limit ${WORKFLOW_LIMITS.maxFiles} sessions, ${WORKFLOW_LIMITS.maxBytes / 1024 / 1024} MB)`
    )
  }
  await watcher.scanFiles(selected.map((t) => t.path))

  const suggestions = generateSkillSuggestions(detectWorkflowPatterns(store.getAll()))

  // Also check subagent patterns for skill candidates
  const { scanSubagents } = await import('../features/subagent-intel.js')
  const subagentSummary = scanSubagents(cwd, { metaOnly: true })
  if (subagentSummary.total > 0) {
    suggestions.push(...generateSubagentSkillSuggestions(subagentSummary.signals))
  }

  const offeredPath = resolve(homedir(), '.clauditor/offered-skills.json')
  let offered: string[] = []
  try {
    offered = JSON.parse(readFileSync(offeredPath, 'utf-8'))
  } catch {
    // Nothing offered yet
  }
  const next = suggestions.find((s) => !offered.includes(`${cwd}\n${s.name}`))
  if (!next) return null

  writeJsonFileAtomic(offeredPath, [...offered, `${cwd}\n${next.name}`].slice(-500))
  return next.prompt
}

/**
 * Scan recent sessions for health issues worth warning about.
 */
async function checkRecentSessions(transcripts: Transcript[]): Promise<string[]> {
  // Each distinct warning, with the projects it was seen in
  const issues = new Map<string, Set<string>>()
  const oneDayAgo = Date.now() - DAY_MS
  const pastDay = transcripts.filter((t) => t.mtimeMs > oneDayAgo)
  const checked = new Map<string, number>()
  let total = 0
  let read = 0

  for (const file of newestPerProject(pastDay, HEALTH_READS)) {
    if (total >= HEALTH_LIMITS.total) break
    const inProject = checked.get(file.project) ?? 0
    if (inProject >= HEALTH_LIMITS.perProject) continue
    read++
    try {
      const records = await parseJsonlTail(file.path, HEALTH_TAIL_BYTES)
      const turns = extractTurns(records)
      if (turns.length < 3) {
        if (file.size > HEALTH_TAIL_BYTES) note(`health not checked, records too large: ${file.path}`)
        continue
      }
      checked.set(file.project, inProject + 1)
      total++

      const project = oneLine(extractSessionContext(records).projectName ?? file.project, 60)
      const add = (issue: string) => issues.set(issue, (issues.get(issue) ?? new Set()).add(project))

      const cacheHealth = detectCacheDegradation(turns)
      if (cacheHealth.degradationDetected) {
        add(
          `A recent session had broken cache (${(cacheHealth.lastCacheRatio * 100).toFixed(0)}% hit ratio). ` +
          `If resuming it, expect slow responses and high quota usage.`
        )
      }

      // Judge the turns first. A marker older than the tail is searched for only
      // when there is something to report.
      const anomaly = detectResumeAnomaly(turns, true)
      const isResumed =
        anomaly.detected &&
        (hasResumeBoundary(records) ||
          (file.size > HEALTH_TAIL_BYTES &&
            (await hasCompactBoundaryBefore(file.path, file.size - HEALTH_TAIL_BYTES))))
      if (isResumed) {
        add(
          `A recent session had anomalies after compaction (${anomaly.outputTokenSpike ? 'token explosion' : 'cache invalidation'}). ` +
          `Starting fresh is safer than resuming.`
        )
      }
    } catch (err) {
      reportReadError(err, file.path)
    }
  }

  if (read < pastDay.length) {
    note(
      `health checked ${total} of ${pastDay.length} sessions from the past day ` +
      `(limit ${HEALTH_LIMITS.perProject} per project, ${HEALTH_LIMITS.total} in total)`
    )
  }

  const lines = [...issues].map(([issue, projects]) => `${issue} Seen in: ${[...projects].slice(0, 3).join(', ')}.`)
  if (lines.length <= MAX_ISSUES) return lines
  return [...lines.slice(0, MAX_ISSUES), `and ${lines.length - MAX_ISSUES} more warnings`]
}

// Run if invoked directly
handleSessionStartHook().catch((err) => {
  process.stderr.write(`clauditor session-start hook error: ${err}\n`)
  process.stdout.write('{}')
  process.exit(0)
})
