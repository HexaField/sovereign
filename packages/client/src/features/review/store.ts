// The Review view's data: the thread's PRs with their worktrees and, for each repo with a checkout, the commit
// graph of its PR branches. A read starts on open, on a thread switch and on a push; nothing polls while the
// socket is up (the scm store's poll covers a down socket).
//
// Pushes: `tasks` events (a PR was taken, moved, finished) and `scm.changed` on the thread's scope and the
// workspace's org scope (a commit, a checkout, an edit in a worktree). Pushes within `settleMs` make one read.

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

  async function reload(): Promise<void> {
    if (!thread) return
    clearTimeout(timer)
    timer = undefined
    const token = latest.begin()
    const asked = thread
    setLoading(true)
    try {
      const repos = await deps.api.review(asked, token.signal)
      const graphs: Record<string, ScmGraph> = {}
      await Promise.all(
        repos.map(async (r) => {
          const branches = r.prs.flatMap((p) =>
            p.branch?.tip && p.head && p.base ? [{ head: p.head, base: p.base }] : []
          )
          if (!r.checkout || !branches.length) return
          graphs[r.repo] = await deps.api.graph(r.checkout.id, branches, token.signal)
        })
      )
      if (!latest.isCurrent(token) || asked !== thread) return
      setData({ repos, graphs })
      setError(null)
    } catch (err) {
      if (isAbort(err) || !latest.isCurrent(token)) return
      setError((err as Error).message || 'Could not read the review')
    } finally {
      if (latest.isCurrent(token)) setLoading(false)
    }
  }

  function open(threadId: string, orgId: string | null): () => void {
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
    void reload()
    return () => {
      offs.forEach((off) => off())
      deps.ws.unsubscribe(['tasks'])
      clearTimeout(timer)
      timer = undefined
      latest.cancel()
      thread = ''
    }
  }

  return { data, loading, error, reload, open }
}
