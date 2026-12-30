// The Work view's data: the thread's PRs and issues, the PRs' worktrees and, for each repo with a checkout, the commit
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
import { graphBranches } from './review-model.js'

export const TASK_EVENTS = ['task.created', 'task.updated', 'task.reassigned', 'task.state_changed'] as const

/** What the store needs from the WebSocket client (`wsStore` fits). */
export interface ReviewSocket {
  on(type: string, handler: (msg: never) => void): () => void
  subscribe(channels: string[]): void
  unsubscribe(channels: string[]): void
}

/** The branches to draw, by repo slug */
export type GraphScope = Record<string, Array<{ head: string; base: string }>>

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
  /** A graph read is in flight */
  graphsLoading: Accessor<boolean>
  error: Accessor<string | null>
  /** Read now (a push read waiting to settle is replaced) */
  reload(): Promise<void>
  /**
   * Read each repo's graph for these branches only (by repo slug), now and on every read after. Null = every PR
   * branch. The view sets it from what it shows, so a thread of a hundred PRs reads the graph of a few.
   */
  setScope(scope: GraphScope | null): void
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
  /** The branches each repo's graph is read for; null = every PR branch */
  let scope: GraphScope | null = null
  /** What the held graph of each repo was read for */
  const heldKeys: Record<string, string> = {}
  const graphLatest = createLatest()
  const [graphsLoading, setGraphsLoading] = createSignal(false)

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
      // The PR list shows now; each graph arrives on its own
      setData({ repos, graphs: keepGraphs(repos), graphErrors: {} })
      setError(null)
      await loadGraphs(repos, live)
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

  /** The branches of a repo the graph is asked for: the scope's, else every PR branch. */
  const branchesOf = (r: ReviewRepo) => (scope ? (scope[r.repo] ?? []) : graphBranches(r.prs))
  const branchKey = (branches: unknown): string => JSON.stringify(branches)

  /** The graphs held now that were read for the branches asked for now: a narrower ask never shows a wider graph. */
  function keepGraphs(repos: ReviewRepo[]): Record<string, ScmGraph> {
    const before = data()?.graphs ?? {}
    return Object.fromEntries(
      repos.flatMap((r) =>
        before[r.repo] && heldKeys[r.repo] === branchKey(branchesOf(r)) ? [[r.repo, before[r.repo]] as const] : []
      )
    )
  }

  /** Read the graph of each repo with a checkout and branches in scope. A newer call replaces one in flight. */
  async function loadGraphs(repos: ReviewRepo[], alive: () => boolean): Promise<void> {
    const token = graphLatest.begin()
    const ok = () => alive() && graphLatest.isCurrent(token)
    const jobs = repos.flatMap((r) => {
      const branches = branchesOf(r)
      return r.checkout && branches.length ? [{ repo: r.repo, checkout: r.checkout.id, branches }] : []
    })
    let graphs = keepGraphs(repos)
    let graphErrors: Record<string, string> = {}
    for (const r of repos) if (!jobs.some((j) => j.repo === r.repo)) delete heldKeys[r.repo]
    const publish = () => setData({ repos, graphs, graphErrors })
    publish()
    setGraphsLoading(jobs.length > 0)
    try {
      await Promise.all(
        jobs.map(async (j) => {
          try {
            const g = await deps.api.graph(j.checkout, j.branches, token.signal)
            if (!ok()) return
            graphs = { ...graphs, [j.repo]: g }
            heldKeys[j.repo] = branchKey(j.branches)
            const { [j.repo]: _gone, ...rest } = graphErrors
            graphErrors = rest
          } catch (err) {
            if (isAbort(err) || !ok()) return
            graphErrors = { ...graphErrors, [j.repo]: (err as Error).message || 'Could not read the graph' }
            delete heldKeys[j.repo]
          }
          publish()
        })
      )
    } finally {
      if (ok()) setGraphsLoading(false)
    }
  }

  function setScope(next: GraphScope | null): void {
    if (branchKey(next) === branchKey(scope)) return
    scope = next
    const d = data()
    if (d && thread) void loadGraphs(d.repos, () => true)
  }

  function open(threadId: string, orgId: string | null): () => void {
    // An explicit thread switch is the one thing that cancels a read in flight
    latest.cancel()
    graphLatest.cancel()
    setGraphsLoading(false)
    for (const k of Object.keys(heldKeys)) delete heldKeys[k]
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
      graphLatest.cancel()
      setGraphsLoading(false)
      running = undefined
      stale = false
      thread = ''
    }
  }

  return { data, loading, graphsLoading, error, reload, open, setScope }
}
