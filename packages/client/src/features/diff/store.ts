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
// Remembered per browser; the Diff tab and the Forge's Graph diff share it.
const VIEW_MODE_KEY = 'sovereign:diff-view-mode'

function storedViewMode(): DiffViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === 'split' ? 'split' : 'unified'
  } catch {
    return 'unified'
  }
}

const [diffViewMode, setViewMode] = createSignal<DiffViewMode>(storedViewMode())

function setDiffViewMode(mode: DiffViewMode): void {
  setViewMode(mode)
  try {
    localStorage.setItem(VIEW_MODE_KEY, mode)
  } catch {
    /* private mode: the choice lasts as long as the page */
  }
}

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
} {
  const [res] = createResource(
    () => [threadId() ?? '', gitContextVersion()] as const,
    async ([tid]) => ({ tid, ctxs: tid ? await loadGitContext(tid) : null })
  )
  return {
    // `res.latest` suspends the reader's <Suspense> until the first answer: the header reads this, and a slow git run
    // must not blank it. Read it only once it holds an answer (`ready`, or `refreshing` on a later fetch).
    contexts: () => (res.state === 'ready' || res.state === 'refreshing' ? contextsFor(res.latest, threadId()) : null)
  }
}

/** Drop a thread's copy (after a pin changes which repos it shows). */
export function invalidateGitContext(threadId: string): void {
  contextCache.delete(threadId)
}

/** Forget every shared copy (tests). */
export function clearGitCaches(): void {
  contextCache.clear()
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
