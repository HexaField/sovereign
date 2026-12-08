// The Diff tab's view of a thread's checkouts, read from the `scm` store (thread scope). The sidebar and the content
// panel each call `createDiffTab`; they share the store's entries, so both make one request per key between them,
// and the Git tab reads the same checkouts.

import { createMemo, createResource, createEffect } from 'solid-js'
import type { ScmStore } from '../scm/store.js'
import type { ScmAgainst, ScmChange, ScmCheckout } from '../scm/types.js'
import { defaultAgainst, dirtyCount, threadScope } from '../scm/model.js'
import { useHeld, useScmScope } from '../scm/use-scm.js'
import {
  createThreadGitContext,
  fetchThreadPinnedRepo,
  selectedCommit,
  selectedRepo,
  setSelectedCommit,
  setSelectedFile,
  setSelectedRepo,
  type CommitInfo,
  type ThreadGitContext
} from './store.js'

/** The sidebar's "Uncommitted changes" entry in `selectedCommit`. */
export const UNCOMMITTED = 'uncommitted'

const trimSlash = (p: string) => p.replace(/\/+$/, '')

/** What the changes are read against: the picked commit, uncommitted work, or the checkout's default. */
export function againstFor(commit: string | null, checkout: Pick<ScmCheckout, 'branch' | 'baseRef'>): ScmAgainst {
  if (commit === UNCOMMITTED) return 'uncommitted'
  if (commit) return `commit:${commit}`
  return defaultAgainst(checkout)
}

/** Busiest first: uncommitted files plus commits ahead (stable for ties). */
export function sortCheckouts(checkouts: ScmCheckout[]): ScmCheckout[] {
  const weight = (c: ScmCheckout) => (c.missing ? -1 : dirtyCount(c) + c.ahead)
  return [...checkouts].sort((a, b) => weight(b) - weight(a))
}

/** A pinned thread shows only its pinned checkout. */
export function visibleCheckouts(sorted: ScmCheckout[], pinned: string | null | undefined): ScmCheckout[] {
  if (!pinned) return sorted
  const p = trimSlash(pinned)
  return sorted.filter((c) => trimSlash(c.path) === p)
}

/** The git-context entry (the commit list's source) for a checkout. */
export function contextForCheckout(ctxs: ThreadGitContext[] | null, c: Pick<ScmCheckout, 'path'> | null) {
  if (!ctxs || !c) return null
  const p = trimSlash(c.path)
  return ctxs.find((x) => trimSlash(x.repoRoot) === p) ?? null
}

/** One row per path: an uncommitted file both staged and changed lists once in the Diff tab. */
export function uniqueByPath(changes: ScmChange[]): ScmChange[] {
  const seen = new Map<string, ScmChange>()
  for (const c of changes) {
    const prev = seen.get(c.path)
    if (!prev) seen.set(c.path, c)
    else seen.set(c.path, { ...prev, additions: prev.additions + c.additions, deletions: prev.deletions + c.deletions })
  }
  return [...seen.values()]
}

export function viewLabel(commit: string | null, against: ScmAgainst | null): string {
  if (commit === UNCOMMITTED) return 'Uncommitted'
  if (commit) return `Commit ${commit.slice(0, 7)}`
  return against === 'uncommitted' ? 'Uncommitted' : 'Branch diff'
}

export function totals(changes: ScmChange[]): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const c of changes) {
    additions += c.additions
    deletions += c.deletions
  }
  return { additions, deletions }
}

export interface DiffTab {
  threadId: () => string | null
  /** Every checkout of the thread, busiest first. */
  all: () => ScmCheckout[]
  /** What the picker leaves visible (the pinned one, when pinned). */
  shown: () => ScmCheckout[]
  active: () => ScmCheckout | null
  pinned: () => string | null | undefined
  refetchPinned: () => void
  loading: () => boolean
  against: () => ScmAgainst | null
  /** The active checkout's changes against `against()`, held while shown. */
  changes: () => ScmChange[]
  changesLoading: () => boolean
  changesLoaded: () => boolean
  commits: () => CommitInfo[]
  /** Re-read the thread's status (a pin changed what it lists). */
  refreshStatus: () => void
}

export function createDiffTab(store: ScmStore, threadId: () => string | null | undefined): DiffTab {
  const tid = () => threadId() ?? null
  const scope = () => (tid() ? threadScope(tid()!) : null)
  const status = useScmScope(store, scope)
  const [pinned, { refetch }] = createResource(tid, (t) => fetchThreadPinnedRepo(t))
  const all = createMemo(() => sortCheckouts(status()?.()?.checkouts ?? []))
  const shown = createMemo(() => visibleCheckouts(all(), pinned()))
  const active = createMemo(() => {
    const list = shown()
    return list.find((c) => c.id === selectedRepo()) ?? list[0] ?? null
  })
  // A selection the thread no longer shows falls back to the first checkout, clearing file and commit
  createEffect(() => {
    const list = shown()
    if (!list.length) return
    const sel = selectedRepo()
    if (!sel || !list.some((c) => c.id === sel)) {
      setSelectedRepo(list[0].id)
      setSelectedFile(null)
      setSelectedCommit(null)
    }
  })
  const activeId = createMemo(() => active()?.id ?? null)
  const against = createMemo<ScmAgainst | null>(() => {
    const c = active()
    return c ? againstFor(selectedCommit(), c) : null
  })
  const changesRes = useHeld(store, () => {
    const id = activeId()
    const a = against()
    return id && a && !active()?.missing ? store.changes(id, a) : null
  })
  // The commit list still comes from the thread's git context (the header's shared copy): no scm route lists commits
  const { contexts } = createThreadGitContext(tid)
  const commits = createMemo(() => contextForCheckout(contexts(), active())?.commits ?? [])

  return {
    threadId: tid,
    all,
    shown,
    active,
    pinned: () => pinned(),
    refetchPinned: () => void refetch(),
    loading: () => !!status()?.loading() && !status()?.(),
    against,
    changes: () => uniqueByPath(changesRes()?.()?.changes ?? []),
    changesLoading: () => !!changesRes()?.loading(),
    changesLoaded: () => changesRes()?.() !== undefined,
    commits,
    refreshStatus: () => {
      const s = scope()
      if (s) void store.status(s).refetch()
    }
  }
}
