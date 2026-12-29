import { watch, type FSWatcher } from 'chokidar'
import { resolve, basename, sep } from 'node:path'
import { homedir } from 'node:os'
import { readdir, stat } from 'node:fs/promises'
import { readJsonlFrom, extractTurns, extractModel, extractSessionContext } from './parser.js'
import { hasResumeBoundary } from '../features/resume-detector.js'
import { SessionStore } from './store.js'
import { reportReadError } from './recent-transcripts.js'
import type { SessionRecord } from '../types.js'

export interface WatcherOptions {
  projectsDir?: string
  projectPath?: string
  pollInterval?: number
}

export class SessionWatcher {
  private watcher: FSWatcher | null = null
  private store: SessionStore
  private projectsDir: string
  private projectPath: string | null
  private pending = new Map<string, Promise<void>>()
  private pollInterval: number

  // Track file offsets for incremental reading
  private fileOffsets = new Map<string, number>()
  // Cache parsed records per file so we only parse new lines.
  // Only filled while watching: one-shot scans never read it back.
  private fileRecords = new Map<string, SessionRecord[]>()
  private retainRecords = false

  constructor(store: SessionStore, options: WatcherOptions = {}) {
    this.store = store
    this.projectsDir = resolveHome(options.projectsDir || '~/.claude/projects')
    this.projectPath = options.projectPath || null
    this.pollInterval = options.pollInterval || 1000
  }

  async start(): Promise<void> {
    this.retainRecords = true

    // Eagerly scan existing files first so the TUI has data immediately
    await this.scanAll()

    const watchDir = this.projectPath
      ? resolve(this.projectsDir, encodeProjectPath(this.projectPath))
      : this.projectsDir

    // Watch the directory directly — chokidar v4 has issues with
    // glob patterns like **/*.jsonl on some systems. Filter in handlers.
    this.watcher = watch(watchDir, {
      persistent: true,
      ignoreInitial: true,
      usePolling: true,
      interval: this.pollInterval,
      depth: 4,
    })

    this.watcher.on('add', (filePath) => {
      if (filePath.endsWith('.jsonl')) this.processFile(filePath)
    })
    this.watcher.on('change', (filePath) => {
      if (filePath.endsWith('.jsonl')) this.queueIncremental(filePath)
    })
  }

  async stop(): Promise<void> {
    if (this.watcher) {
      await this.watcher.close()
      this.watcher = null
    }
  }

  getStore(): SessionStore {
    return this.store
  }

  async scanAll(): Promise<void> {
    const dir = this.projectPath
      ? resolve(this.projectsDir, encodeProjectPath(this.projectPath))
      : this.projectsDir

    await this.scanDirectory(dir)
  }

  /**
   * Parse only the given transcripts, for callers that must not read the whole history.
   */
  async scanFiles(filePaths: string[]): Promise<void> {
    for (const filePath of filePaths) {
      await this.processFile(filePath)
    }
  }

  private async scanDirectory(dir: string): Promise<void> {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = resolve(dir, entry.name)
        // Projects can be symlinked in. Only the top level follows links, to avoid loops
        const linked = entry.isSymbolicLink() && dir === this.projectsDir &&
          (await stat(fullPath).catch(() => null))?.isDirectory()
        if (entry.isDirectory() || linked) {
          await this.scanDirectory(fullPath)
        } else if (entry.name.endsWith('.jsonl')) {
          await this.processFile(fullPath)
        }
      }
    } catch (err) {
      // A missing directory is fine
      reportReadError(err, dir)
    }
  }

  /**
   * Full parse — used for initial scan and new files.
   */
  private async processFile(filePath: string): Promise<void> {
    try {
      // A named pipe here would block the reader forever
      if (!(await stat(filePath)).isFile()) return

      const { records, end } = await readJsonlFrom(filePath, 0)

      // Records are only needed for incremental reads, so keep them only while
      // watching. A one-shot scan would otherwise hold every transcript in memory.
      if (this.retainRecords) {
        this.fileRecords.set(filePath, records)
        this.fileOffsets.set(filePath, end)
      }

      this.updateStore(filePath, records)
    } catch (err) {
      // Skip this file, but say why
      reportReadError(err, filePath)
    }
  }

  /** One read per file at a time, so two changes cannot append the same records. */
  private queueIncremental(filePath: string): void {
    const previous = this.pending.get(filePath) ?? Promise.resolve()
    this.pending.set(filePath, previous.then(() => this.processFileIncremental(filePath)))
  }

  /**
   * Incremental parse — only read new bytes appended since last read.
   * Falls back to full parse if incremental read fails.
   */
  private async processFileIncremental(filePath: string): Promise<void> {
    const lastOffset = this.fileOffsets.get(filePath)

    if (lastOffset === undefined) {
      // Never seen this file — do a full parse
      return this.processFile(filePath)
    }

    try {
      const fileStat = await stat(filePath)

      if (fileStat.size <= lastOffset) {
        // File was truncated or unchanged — full re-parse
        return this.processFile(filePath)
      }

      const { records, end } = await readJsonlFrom(filePath, lastOffset)

      // Append new records to cache
      const allRecords = [...(this.fileRecords.get(filePath) || []), ...records]
      this.fileRecords.set(filePath, allRecords)
      this.fileOffsets.set(filePath, end)

      this.updateStore(filePath, allRecords)
    } catch {
      // Incremental failed — fall back to full parse
      return this.processFile(filePath)
    }
  }

  private updateStore(filePath: string, records: SessionRecord[]): void {
    const sessionId = extractSessionId(filePath)
    const projectPath = extractProjectPath(filePath, this.projectsDir)
    const turns = extractTurns(records)
    const model = extractModel(records)
    const context = extractSessionContext(records)
    const isResumed = hasResumeBoundary(records)

    if (turns.length > 0) {
      this.store.update(sessionId, filePath, projectPath, turns, model, context, isResumed)
    }
  }
}

export function encodeProjectPath(projectPath: string): string {
  return projectPath.replace(/[^a-zA-Z0-9]/g, '-')
}

function extractSessionId(filePath: string): string {
  const filename = basename(filePath)
  return filename.replace('.jsonl', '')
}

function extractProjectPath(filePath: string, projectsDir: string): string {
  const relative = filePath
    .replace(projectsDir + sep, '')
    .replace(projectsDir + '/', '')
  const parts = relative.split(sep)
  return parts[0] || 'unknown'
}

function resolveHome(filepath: string): string {
  if (filepath.startsWith('~/')) {
    return resolve(homedir(), filepath.slice(2))
  }
  return filepath
}
