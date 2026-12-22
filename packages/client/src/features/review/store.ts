// The Review view's data: the thread's PRs with their worktrees and, for each repo with a checkout, the commit
// graph of its PR branches. A read starts on open, on a thread switch and on a push; nothing polls while the
// socket is up (the scm store's poll covers a down socket).
//
// Pushes: `tasks` events (a PR was taken, moved, finished) and `scm.changed` on the thread's scope and the
// workspace's org scope (a commit, a checkout, an edit in a worktree). Pushes within `settleMs` make one read. A push
// during a read does not abort it: it marks the data stale and one more read follows when the current one settles,
// so a busy thread (a push every few seconds, a read that takes longer) still completes reads. The PR list shows when
// the review read answers; each repo's graph loads on its own and a failed one is an error for that repo only.

import { createSignal, type Accessor } from 'solid-js'
import { createLatest, isAbort } from '../../lib/latest.js'
import type { ScmGraph, ScmScope } from '../scm/types.js'
import type { ReviewApi, ReviewRepo } from './api.js'

export const TASK_EVENTS = ['task.created', 'task.updated', 'task.reassigned', 'task.state_changed'] as const

/** What the store needs from the WebSocket client (`wsStore` fits). */
export interface ReviewSocket {
  on(type: string, handler: (msg: never) => void): () => void
  subscribe(channels: string[]): void
  unsubscribe(channels: string[]): void
}

export interface ReviewStoreDeps {
  api: ReviewApi
  ws: ReviewSocket
  /** Keep scm scopes live while the store is open: the scm store's `watch` */
  watchScope: (scope: ScmScope) => () => void
  settleMs?: number
}

export interface ReviewData {
  repos: ReviewRepo[]
  /** The graph of each repo's PR branches, by repo slug; absent while loading or without a checkout */
  graphs: Record<string, ScmGraph>
  /** Why a repo's graph could not be read, by repo slug; the rest of the view works */
  graphErrors: Record<string, string>
}

export interface ReviewStore {
  data: Accessor<ReviewData | undefined>
  loading: Accessor<boolean>
  error: Accessor<string | null>
  /** Read now (a push read waiting to settle is replaced) */
  reload(): Promise<void>
  /** Follow `threadId` (and the org's scope): read, then read again on pushes. Returns stop. */
  open(threadId: string, orgId: string | null): () => void
}

export function createReviewStore(deps: ReviewStoreDeps): ReviewStore {
  const [data, setData] = createSignal<ReviewData | undefined>(undefined)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const latest = createLatest()
  let thread = ''
  let timer: ReturnType<typeof setTimeout> | undefined
  /** The read in flight, and whether a push arrived during it */
  let running: Promise<void> | undefined
  let stale = false

  /**
   * Read now. A read in flight is never aborted by this (pushes arrive every few seconds on a busy thread and a read
   * can take longer): the data is marked stale and exactly one more read starts when the current one settles.
   */
  async function reload(): Promise<void> {
    if (!thread) return
    clearTimeout(timer)
    timer = undefined
    if (running) {
      stale = true
      return running
    }
    return start()
  }

  function start(): Promise<void> {
    stale = false
    const read = readOnce()
    running = read
    return read
  }

  async function readOnce(): Promise<void> {
    const token = latest.begin()
    const asked = thread
    const live = () => latest.isCurrent(token) && asked === thread
    setLoading(true)
    try {
      const repos = await deps.api.review(asked, token.signal)
      if (!live()) return
      const jobs = repos.flatMap((r) => {
        const branches = r.prs.flatMap((p) =>
          p.branch?.tip && p.head && p.base ? [{ head: p.head, base: p.base }] : []
        )
        return r.checkout && branches.length ? [{ repo: r.repo, checkout: r.checkout.id, branches }] : []
      })
      // The PR list shows now; each graph arrives on its own (the last one stays until its repo's new one answers)
      let graphs: Record<string, ScmGraph> = {}
      const before = data()?.graphs ?? {}
      for (const j of jobs) if (before[j.repo]) graphs[j.repo] = before[j.repo]
      let graphErrors: Record<string, string> = {}
      const publish = () => setData({ repos, graphs, graphErrors })
      publish()
      setError(null)
      await Promise.all(
        jobs.map(async (j) => {
          try {
            const g = await deps.api.graph(j.checkout, j.branches, token.signal)
            if (!live()) return
            graphs = { ...graphs, [j.repo]: g }
            const { [j.repo]: _gone, ...rest } = graphErrors
            graphErrors = rest
          } catch (err) {
            if (isAbort(err) || !live()) return
            graphErrors = { ...graphErrors, [j.repo]: (err as Error).message || 'Could not read the graph' }
          }
          publish()
        })
      )
    } catch (err) {
      if (isAbort(err) || !live()) return
      setError((err as Error).message || 'Could not read the review')
    } finally {
      if (live()) {
        setLoading(false)
        running = undefined
        if (stale) void start()
      }
    }
  }

  function open(threadId: string, orgId: string | null): () => void {
    // An explicit thread switch is the one thing that cancels a read in flight
    latest.cancel()
    running = undefined
    stale = false
    thread = threadId
    setData(undefined)
    setError(null)
    const scopes: ScmScope[] = [`thread:${threadId}`]
    if (orgId && orgId !== '_global') scopes.push(`org:${orgId}`)
    const soon = () => {
      if (timer) return
      timer = setTimeout(() => void reload(), deps.settleMs ?? 250)
    }
    deps.ws.subscribe(['tasks'])
    const offs = [
      ...TASK_EVENTS.map((type) => deps.ws.on(type, soon)),
      deps.ws.on('scm.changed', (msg: { scope: ScmScope }) => {
        if (scopes.includes(msg.scope)) soon()
      }),
      deps.ws.on('ws.reconnected', soon),
      ...scopes.map((s) => deps.watchScope(s))
    ]
    void start()
    return () => {
      offs.forEach((off) => off())
      deps.ws.unsubscribe(['tasks'])
      clearTimeout(timer)
      timer = undefined
      latest.cancel()
      running = undefined
      stale = false
      thread = ''
    }
  }

  return { data, loading, error, reload, open }
}
