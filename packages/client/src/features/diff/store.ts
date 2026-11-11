import { createResource, createSignal } from 'solid-js'
import { apiFetch } from '../../lib/api.js'

export interface DiffFile {
  path: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  oldPath?: string
}

export interface GitHubPrInfo {
  number: number
  url: string
  state: string
  title: string
}

export interface CommitInfo {
  hash: string
  shortHash: string
  message: string
  author: string
  date: string
  refs?: string[]
}

export interface ThreadGitContext {
  repoRoot: string
  repoName: string
  branch: string
  baseBranch: string
  aheadBy: number
  files: DiffFile[]
  commits?: CommitInfo[]
  remote?: { url: string; owner: string; repo: string }
  pr?: GitHubPrInfo
}

export type DiffViewMode = 'unified' | 'split'

// ── Signals ─────────────────────────────────────────────────────────────
const [selectedFile, setSelectedFile] = createSignal<string | null>(null)
const [selectedRepo, setSelectedRepo] = createSignal<string | null>(null)
const [selectedCommit, setSelectedCommit] = createSignal<string | null>(null)
const [diffViewMode, setDiffViewMode] = createSignal<DiffViewMode>('unified')

// ── Fetch helpers ───────────────────────────────────────────────────────
export async function fetchGitContext(threadId: string): Promise<ThreadGitContext[] | null> {
  try {
    const res = await apiFetch(`api/threads/${encodeURIComponent(threadId)}/git-context`)
    if (!res.ok) return null
    const data = await res.json()
    return data.contexts ?? null
  } catch {
    return null
  }
}

export async function fetchFileDiff(
  threadId: string,
  repo: string,
  file?: string,
  commit?: string
): Promise<string | null> {
  try {
    const params = new URLSearchParams({ repo })
    if (file) params.set('file', file)
    if (commit) params.set('commit', commit)
    const res = await apiFetch(`api/threads/${encodeURIComponent(threadId)}/diff?${params}`)
    if (!res.ok) return null
    const data = await res.json()
    return data.diff ?? null
  } catch {
    return null
  }
}

// ── Shared copies ───────────────────────────────────────────────────────
// The header, the diff sidebar and the diff content panel all show a thread's git context; each fetched its own
// copy, and each fetch costs the server several git runs per repo. They now share one copy per thread.

/** A copy younger than this is reused: the header polls every 30 s, a panel opened in between reads its copy. */
export const GIT_CONTEXT_FRESH_MS = 10_000

interface ContextEntry {
  promise: Promise<ThreadGitContext[] | null>
  /** When it settled; undefined while in flight. */
  at?: number
}

const contextCache = new Map<string, ContextEntry>()
// Bumped whenever a new copy lands: views that track it re-read the shared copy (no new request).
const [gitContextVersion, setGitContextVersion] = createSignal(0)

/**
 * The thread's git context, shared: a request in flight is joined, a copy younger than `maxAgeMs` is reused, a
 * failed fetch (null) is not kept.
 */
export function loadGitContext(threadId: string, opts: { maxAgeMs?: number } = {}): Promise<ThreadGitContext[] | null> {
  const maxAgeMs = opts.maxAgeMs ?? GIT_CONTEXT_FRESH_MS
  const cached = contextCache.get(threadId)
  if (cached && (cached.at === undefined || Date.now() - cached.at < maxAgeMs)) return cached.promise
  const entry: ContextEntry = { promise: Promise.resolve(null) }
  entry.promise = fetchGitContext(threadId).then((result) => {
    if (contextCache.get(threadId) === entry) {
      if (result === null) contextCache.delete(threadId)
      else {
        entry.at = Date.now()
        setGitContextVersion((v) => v + 1)
      }
    }
    return result
  })
  contextCache.set(threadId, entry)
  return entry.promise
}

/** A label per repo root: its name, or `<parent dir>/<name>` when another shown repo has the same name. */
export function repoLabels(ctxs: Array<Pick<ThreadGitContext, 'repoRoot' | 'repoName'>>): Map<string, string> {
  const count = new Map<string, number>()
  for (const c of ctxs) count.set(c.repoName, (count.get(c.repoName) ?? 0) + 1)
  const labels = new Map<string, string>()
  for (const c of ctxs) {
    const parent = c.repoRoot.replace(/\/+$/, '').split('/').slice(-2, -1)[0]
    labels.set(c.repoRoot, (count.get(c.repoName) ?? 0) > 1 && parent ? `${parent}/${c.repoName}` : c.repoName)
  }
  return labels
}

/** The copy to show for `threadId`: none while the latest result belongs to another thread (a switch in flight). */
export function contextsFor(
  latest: { tid: string; ctxs: ThreadGitContext[] | null } | undefined,
  threadId: string | null | undefined
): ThreadGitContext[] | null {
  return latest && threadId && latest.tid === threadId ? latest.ctxs : null
}

/**
 * The thread's git context as a view reads it. Follows the thread and re-reads the shared copy whenever a new one
 * lands (the header's poll), so the header and both diff panels show one copy from one request. A slow response for
 * a previous thread never shows: the resource keeps only its latest fetch, and `contextsFor` checks the thread.
 */
export function createThreadGitContext(threadId: () => string | null | undefined): {
  contexts: () => ThreadGitContext[] | null
  loading: () => boolean
} {
  const [res] = createResource(
    () => [threadId() ?? '', gitContextVersion()] as const,
    async ([tid]) => ({ tid, ctxs: tid ? await loadGitContext(tid) : null })
  )
  return {
    contexts: () => contextsFor(res.latest, threadId()),
    loading: () => res.loading && res.latest?.tid !== (threadId() ?? '')
  }
}

/** Drop a thread's copy (after a pin changes which repos it shows). */
export function invalidateGitContext(threadId: string): void {
  contextCache.delete(threadId)
}

const COMMIT_DIFF_CACHE_MAX = 20
// A commit's diff never changes: kept (newest COMMIT_DIFF_CACHE_MAX). Working-tree diffs are only shared in flight.
const diffCache = new Map<string, Promise<string | null>>()
const diffInFlight = new Map<string, Promise<string | null>>()

/** `fetchFileDiff`, shared: one request per diff in flight, and one per commit diff at all. */
export function loadFileDiff(threadId: string, repo: string, file?: string, commit?: string): Promise<string | null> {
  const key = JSON.stringify([threadId, repo, file ?? '', commit ?? ''])
  const kept = diffCache.get(key)
  if (kept) return kept
  const running = diffInFlight.get(key)
  if (running) return running
  const p = fetchFileDiff(threadId, repo, file, commit).then((diff) => {
    diffInFlight.delete(key)
    if (commit && diff !== null) {
      diffCache.set(key, p)
      while (diffCache.size > COMMIT_DIFF_CACHE_MAX) diffCache.delete(diffCache.keys().next().value!)
    }
    return diff
  })
  diffInFlight.set(key, p)
  return p
}

/** Forget every shared copy (tests). */
export function clearGitCaches(): void {
  contextCache.clear()
  diffCache.clear()
  diffInFlight.clear()
}

export { gitContextVersion }

// ── Pin/unpin repo to thread ────────────────────────────────────────────
export async function pinRepoToThread(threadId: string, repoPath: string): Promise<boolean> {
  try {
    const res = await apiFetch(`api/threads/${encodeURIComponent(threadId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinnedRepoPath: repoPath })
    })
    return res.ok
  } catch {
    return false
  }
}

export async function unpinRepoFromThread(threadId: string): Promise<boolean> {
  try {
    const res = await apiFetch(`api/threads/${encodeURIComponent(threadId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinnedRepoPath: null })
    })
    return res.ok
  } catch {
    return false
  }
}

export async function fetchThreadPinnedRepo(threadId: string): Promise<string | null> {
  try {
    const res = await apiFetch(`api/threads/${encodeURIComponent(threadId)}`)
    if (!res.ok) return null
    const data = await res.json()
    return data.thread?.pinnedRepoPath ?? null
  } catch {
    return null
  }
}

export {
  selectedFile,
  setSelectedFile,
  selectedRepo,
  setSelectedRepo,
  selectedCommit,
  setSelectedCommit,
  diffViewMode,
  setDiffViewMode
}
