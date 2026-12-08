// Tracks which git repos a thread's agent has touched via tool call paths.
// Listens to work items (tool calls), extracts file paths from inputs,
// resolves each to a repo root, and maintains a per-thread set of repo roots.
//
// This replaces workspace-based resolution — the diff viewer shows repos
// the agent actually worked in, not every repo in an org.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { GitCli } from './git.js'

/** Extract absolute file paths from a tool call's input JSON. */
export function extractPaths(toolName: string | undefined, input: string | undefined): string[] {
  if (!toolName || !input) return []

  const paths: string[] = []

  try {
    const parsed = JSON.parse(input)

    // Read, Edit, Write — file_path field
    if (['Read', 'read_file', 'Edit', 'edit_file', 'Write', 'write_file'].includes(toolName)) {
      if (typeof parsed.file_path === 'string' && path.isAbsolute(parsed.file_path)) {
        paths.push(parsed.file_path)
      }
    }

    // Grep, Glob — path field
    if (['Grep', 'Glob', 'grep', 'glob'].includes(toolName)) {
      if (typeof parsed.path === 'string' && path.isAbsolute(parsed.path)) {
        paths.push(parsed.path)
      }
    }

    // Bash — extract paths from the command string
    if (['Bash', 'bash'].includes(toolName)) {
      const cmd = typeof parsed.command === 'string' ? parsed.command : ''
      // Look for `cd /absolute/path` patterns
      const cdMatches = cmd.matchAll(/\bcd\s+(\/[^\s;&|]+)/g)
      for (const m of cdMatches) paths.push(m[1])
      // Look for absolute paths as arguments (common in git, npm, etc.)
      const argMatches = cmd.matchAll(/(?:^|\s)(\/(?:home|tmp|var|opt|usr|etc|workspaces)[^\s;&|"']*)/g)
      for (const m of argMatches) paths.push(m[1])
    }

    // codegraph_explore — projectPath
    if (toolName.includes('codegraph')) {
      if (typeof parsed.projectPath === 'string' && path.isAbsolute(parsed.projectPath)) {
        paths.push(parsed.projectPath)
      }
    }

    // semble search / find_related — repo field
    if (toolName.includes('semble')) {
      if (typeof parsed.repo === 'string' && path.isAbsolute(parsed.repo)) {
        paths.push(parsed.repo)
      }
    }
  } catch {
    // Input not valid JSON — skip
  }

  return paths
}

export interface RepoTrackerOpts {
  /** The repo list (`{ threadId: repoRoot[] }`). Touch times go beside it, in `<name>-touched.json`. */
  persistPath?: string
}

export interface RepoViewOptions {
  /** Repos last touched before this (ms since epoch) are left out, unless pinned. */
  sinceMs: number
  /** Always shown (if on disk), first. */
  pinned?: string[]
  /** Touch time for a repo recorded before touch times were kept; without it, such a repo counts as old. */
  untimedAt?: number
  /** Checkouts under these roots are left out unless pinned. Default: the OS temp dir and /tmp. */
  tmpRoots?: string[]
}

/** A touch moves the stored time only after this long, so tool calls do not rewrite the file each time. */
const TOUCH_PERSIST_GRAIN_MS = 10 * 60_000

function isUnder(p: string, root: string): boolean {
  const r = path.resolve(root)
  return p === r || p.startsWith(r.endsWith(path.sep) ? r : r + path.sep)
}

export interface RepoTracker {
  /** Every repo root the thread has ever touched (the full history; never pruned). */
  getRepos(threadId: string): string[]
  /** When the thread last touched each repo; a repo recorded before touch times were kept is absent. */
  touchedAt(threadId: string): Map<string, number>
  /**
   * The repos a thread's views show: pinned ones, then those touched since `sinceMs`, newest first.
   * Only repos on disk; temp checkouts only when pinned. The history (`getRepos`) keeps everything.
   */
  viewRepos(threadId: string, opts: RepoViewOptions): string[]
  /** Process a work item from the bus and track any repo roots found. */
  trackWorkItem(threadId: string, toolName: string | undefined, input: string | undefined): Promise<void>
  /**
   * Seed repos from history log messages. Call once per thread on first access
   * to populate the tracker from prior tool calls (survives server restarts).
   * Messages should be raw history log entries (ChatMessage-shaped objects).
   */
  seedFromHistory(threadId: string, messages: unknown[]): Promise<void>
  /** Check whether a thread has already been seeded (to avoid re-scanning). */
  hasSeeded(threadId: string): boolean
}

export function createRepoTracker(gitCli: GitCli, opts?: RepoTrackerOpts): RepoTracker {
  const persistPath = opts?.persistPath
  // Touch times live in their own file so the repo list keeps the format older builds read.
  const touchedPath = persistPath ? persistPath.replace(/(\.json)?$/, '-touched.json') : undefined
  // threadId → Set of resolved repo roots
  const tracked = new Map<string, Set<string>>()
  // threadId → repo root → last touch (ms)
  const touched = new Map<string, Map<string, number>>()
  // path → resolved repo root (or null if not in a repo). Cache avoids repeat git calls.
  const repoRootCache = new Map<string, string | null>()

  function persistToDisk(): void {
    if (!persistPath || !touchedPath) return
    try {
      const obj: Record<string, string[]> = {}
      for (const [tid, repos] of tracked) {
        if (repos.size > 0) obj[tid] = [...repos]
      }
      const times: Record<string, Record<string, number>> = {}
      for (const [tid, m] of touched) {
        if (m.size > 0) times[tid] = Object.fromEntries(m)
      }
      fs.mkdirSync(path.dirname(persistPath), { recursive: true })
      fs.writeFileSync(persistPath, JSON.stringify(obj))
      fs.writeFileSync(touchedPath, JSON.stringify(times))
    } catch {
      /* best-effort */
    }
  }

  let persistTimer: ReturnType<typeof setTimeout> | undefined
  function schedulePersist(): void {
    if (!persistPath) return
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(persistToDisk, 2_000)
  }

  // Restore from disk on creation
  if (persistPath) {
    try {
      const raw = fs.readFileSync(persistPath, 'utf-8')
      const obj = JSON.parse(raw) as Record<string, string[]>
      for (const [tid, repos] of Object.entries(obj)) {
        if (Array.isArray(repos) && repos.length > 0) {
          tracked.set(tid, new Set(repos))
        }
      }
    } catch {
      /* file missing or corrupt — start fresh */
    }
  }
  if (touchedPath) {
    try {
      const obj = JSON.parse(fs.readFileSync(touchedPath, 'utf-8')) as Record<string, Record<string, number>>
      for (const [tid, times] of Object.entries(obj)) {
        if (!times || typeof times !== 'object') continue
        const m = new Map<string, number>()
        for (const [repo, at] of Object.entries(times)) if (typeof at === 'number') m.set(repo, at)
        touched.set(tid, m)
      }
    } catch {
      /* none yet: repos recorded before touch times count as untimed */
    }
  }

  async function resolveRepoRoot(filePath: string): Promise<string | null> {
    // Resolve to directory — if it looks like a file, use its parent
    const dir = filePath.includes('.') ? path.dirname(filePath) : filePath
    if (repoRootCache.has(dir)) return repoRootCache.get(dir)!

    const root = await gitCli.repoRoot(dir)
    repoRootCache.set(dir, root)
    // Also cache the root itself for faster future lookups
    if (root) repoRootCache.set(root, root)
    return root
  }

  const seeded = new Set<string>()

  async function trackPaths(threadId: string, paths: string[]): Promise<void> {
    if (!paths.length) return

    let threadRepos = tracked.get(threadId)
    if (!threadRepos) {
      threadRepos = new Set()
      tracked.set(threadId, threadRepos)
    }

    let times = touched.get(threadId)
    if (!times) {
      times = new Map()
      touched.set(threadId, times)
    }

    let changed = false
    for (const p of paths) {
      try {
        const root = await resolveRepoRoot(p)
        if (!root) continue
        if (!threadRepos.has(root)) {
          threadRepos.add(root)
          changed = true
        }
        const now = Date.now()
        const prev = times.get(root)
        if (prev === undefined || now - prev >= TOUCH_PERSIST_GRAIN_MS) changed = true
        if (prev === undefined || now > prev) times.set(root, now)
      } catch {
        // Can't resolve — skip silently
      }
    }
    if (changed) schedulePersist()
  }

  return {
    getRepos(threadId: string): string[] {
      const repos = tracked.get(threadId)
      return repos ? [...repos] : []
    },

    touchedAt(threadId: string): Map<string, number> {
      return new Map(touched.get(threadId) ?? [])
    },

    viewRepos(threadId: string, view: RepoViewOptions): string[] {
      const tmpRoots = view.tmpRoots ?? [os.tmpdir(), '/tmp']
      const times = touched.get(threadId)
      const pinned = (view.pinned ?? []).filter(Boolean)
      const recent: Array<[string, number]> = []
      for (const repo of tracked.get(threadId) ?? []) {
        const at = times?.get(repo) ?? view.untimedAt
        if (at === undefined || at < view.sinceMs) continue
        if (tmpRoots.some((r) => isUnder(repo, r))) continue
        recent.push([repo, at])
      }
      recent.sort((a, b) => b[1] - a[1])
      const out: string[] = []
      for (const repo of [...pinned, ...recent.map(([r]) => r)]) {
        if (out.includes(repo) || !fs.existsSync(repo)) continue
        out.push(repo)
      }
      return out
    },

    async trackWorkItem(threadId: string, toolName: string | undefined, input: string | undefined): Promise<void> {
      const paths = extractPaths(toolName, input)
      await trackPaths(threadId, paths)
    },

    async seedFromHistory(threadId: string, messages: unknown[]): Promise<void> {
      if (seeded.has(threadId)) return
      seeded.add(threadId)

      // Extract tool calls from history messages. History log entries follow
      // the ChatMessage shape — role: 'assistant' messages contain content
      // blocks with type: 'tool_use', and work items have name + input.
      for (const msg of messages) {
        const m = msg as Record<string, unknown>

        // SDK-style: content blocks with tool_use entries
        if (Array.isArray(m.content)) {
          for (const block of m.content) {
            const b = block as Record<string, unknown>
            if (b.type === 'tool_use' && typeof b.name === 'string') {
              const input = typeof b.input === 'string' ? b.input : JSON.stringify(b.input ?? '')
              const paths = extractPaths(b.name, input)
              await trackPaths(threadId, paths)
            }
          }
        }

        // Work-item style: direct name + input fields
        if (typeof m.name === 'string' && m.input !== undefined) {
          const input = typeof m.input === 'string' ? m.input : JSON.stringify(m.input)
          const paths = extractPaths(m.name, input)
          await trackPaths(threadId, paths)
        }
      }
    },

    hasSeeded(threadId: string): boolean {
      return seeded.has(threadId)
    }
  }
}
