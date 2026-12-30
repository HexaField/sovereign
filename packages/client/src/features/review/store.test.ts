import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScmGraph } from '../scm/types.js'
import type { ReviewApi, ReviewPr, ReviewRepo } from './api.js'
import { createReviewStore, type ReviewSocket } from './store.js'

const pr = (number: number, extra: Partial<ReviewPr> = {}): ReviewPr => ({
  taskId: `task://${number}`,
  kind: 'pr',
  number,
  title: `PR ${number}`,
  url: '',
  state: 'open',
  checks: null,
  transientState: null,
  comments: null,
  head: `feat-${number}`,
  base: 'main',
  updatedAt: null,
  ownActivityAt: null,
  mergeable: null,
  reviewState: null,
  nodeId: null,
  membrane: null,
  branch: {
    head: `feat-${number}`,
    base: 'main',
    tip: 'abc',
    remoteOnly: false,
    mergeBase: 'base',
    ahead: 1,
    behind: 0,
    worktree: null
  },
  worktree: null,
  ...extra
})

const repo = (prs: ReviewPr[], checkout = true): ReviewRepo => ({
  repo: 'acme/app',
  checkout: checkout ? { id: 'co', path: '/work/app' } : null,
  worktrees: [],
  prs
})

function fakes(repos: ReviewRepo[]) {
  const handlers = new Map<string, Array<(msg: never) => void>>()
  const ws: ReviewSocket = {
    on: (type, h) => {
      handlers.set(type, [...(handlers.get(type) ?? []), h])
      return () =>
        handlers.set(
          type,
          (handlers.get(type) ?? []).filter((x) => x !== h)
        )
    },
    subscribe: vi.fn(),
    unsubscribe: vi.fn()
  }
  const api: ReviewApi = {
    review: vi.fn(async () => repos),
    graph: vi.fn(async (checkout) => ({ checkout, commits: [], truncated: false }))
  }
  const released = vi.fn()
  const watchScope = vi.fn((_scope: string) => released)
  const emit = (type: string, msg: object = {}) => handlers.get(type)?.forEach((h) => h(msg as never))
  return { ws, api, watchScope, released, emit }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('createReviewStore', () => {
  it('reads the review and the graph of each repo with a checkout and PR branches', async () => {
    const f = fakes([repo([pr(1), pr(2)]), { ...repo([pr(3)], false), repo: 'acme/other' }])
    const store = createReviewStore(f)
    const stop = store.open('th', 'org1')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.api.review).toHaveBeenCalledWith('th', expect.anything())
    expect(f.api.graph).toHaveBeenCalledTimes(1)
    expect(f.api.graph).toHaveBeenCalledWith(
      'co',
      [
        { head: 'feat-1', base: 'main' },
        { head: 'feat-2', base: 'main' }
      ],
      expect.anything()
    )
    expect(Object.keys(store.data()!.graphs)).toEqual(['acme/app'])
    expect(f.watchScope.mock.calls.map((c) => c[0])).toEqual(['thread:th', 'org:org1'])
    expect(f.ws.subscribe).toHaveBeenCalledWith(['tasks'])
    stop()
    expect(f.released).toHaveBeenCalledTimes(2)
    expect(f.ws.unsubscribe).toHaveBeenCalledWith(['tasks'])
  })

  it('reads once for a burst of pushes, and only for its own scopes', async () => {
    const f = fakes([repo([pr(1)])])
    const store = createReviewStore({ ...f, settleMs: 100 })
    store.open('th', '_global')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.watchScope).toHaveBeenCalledTimes(1)
    f.emit('scm.changed', { scope: 'thread:other' })
    await vi.advanceTimersByTimeAsync(500)
    expect(f.api.review).toHaveBeenCalledTimes(1)
    f.emit('scm.changed', { scope: 'thread:th' })
    f.emit('task.updated')
    f.emit('task.reassigned')
    await vi.advanceTimersByTimeAsync(150)
    expect(f.api.review).toHaveBeenCalledTimes(2)
  })

  it('keeps the last data when a read fails, and says why', async () => {
    const f = fakes([repo([pr(1)])])
    const store = createReviewStore({ ...f, settleMs: 10 })
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    f.api.review = vi.fn(async () => {
      throw new Error('boom')
    })
    f.emit('task.updated')
    await vi.advanceTimersByTimeAsync(20)
    expect(store.error()).toBe('boom')
    expect(store.data()!.repos).toHaveLength(1)
  })

  it('does not abort a read in flight on a push, and follows it with exactly one more', async () => {
    const f = fakes([repo([pr(1)])])
    const release: Array<() => void> = []
    const signals: AbortSignal[] = []
    f.api.review = vi.fn(
      (_t: string, signal?: AbortSignal) =>
        new Promise<ReviewRepo[]>((resolve) => {
          if (signal) signals.push(signal)
          release.push(() => resolve([repo([pr(1)])]))
        })
    )
    const store = createReviewStore({ ...f, settleMs: 10 })
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.loading()).toBe(true)
    // A push every 50 ms while the read takes longer: none of them may cancel it
    for (let i = 0; i < 6; i++) {
      f.emit('task.updated')
      f.emit('scm.changed', { scope: 'thread:th' })
      await vi.advanceTimersByTimeAsync(50)
    }
    expect(f.api.review).toHaveBeenCalledTimes(1)
    expect(signals[0].aborted).toBe(false)
    release[0]()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.data()!.repos).toHaveLength(1)
    // One follow-up read for all of those pushes
    expect(f.api.review).toHaveBeenCalledTimes(2)
    expect(store.loading()).toBe(true)
    release[1]()
    await vi.advanceTimersByTimeAsync(100)
    expect(f.api.review).toHaveBeenCalledTimes(2)
    expect(store.loading()).toBe(false)
  })

  it('reads nothing more when no push came during the read', async () => {
    const f = fakes([repo([pr(1)])])
    const store = createReviewStore({ ...f, settleMs: 10 })
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(100)
    expect(f.api.review).toHaveBeenCalledTimes(1)
    expect(store.loading()).toBe(false)
  })

  it('cancels a read in flight when the thread switches', async () => {
    const f = fakes([repo([pr(1)])])
    const signals: AbortSignal[] = []
    f.api.review = vi.fn(
      (_t: string, signal?: AbortSignal) =>
        new Promise<ReviewRepo[]>(() => {
          if (signal) signals.push(signal)
        })
    )
    const store = createReviewStore({ ...f, settleMs: 10 })
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    store.open('other', null)
    await vi.advanceTimersByTimeAsync(0)
    expect(signals[0].aborted).toBe(true)
    expect(f.api.review).toHaveBeenCalledTimes(2)
    expect(f.api.review).toHaveBeenLastCalledWith('other', expect.anything())
  })

  it('shows the PR list before any graph settles, and loads each graph on its own', async () => {
    const other = { ...repo([pr(3)]), repo: 'acme/other', checkout: { id: 'co2', path: '/work/other' } }
    const f = fakes([repo([pr(1)]), other])
    const finish: Record<string, () => void> = {}
    f.api.graph = vi.fn(
      (checkout: string) =>
        new Promise<ScmGraph>((resolve) => {
          finish[checkout] = () => resolve({ checkout, commits: [], truncated: false })
        })
    )
    const store = createReviewStore(f)
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.data()!.repos.map((r) => r.repo)).toEqual(['acme/app', 'acme/other'])
    expect(store.data()!.graphs).toEqual({})
    expect(store.loading()).toBe(true)
    finish['co2']()
    await vi.advanceTimersByTimeAsync(0)
    expect(Object.keys(store.data()!.graphs)).toEqual(['acme/other'])
    finish['co']()
    await vi.advanceTimersByTimeAsync(0)
    expect(Object.keys(store.data()!.graphs).sort()).toEqual(['acme/app', 'acme/other'])
    expect(store.loading()).toBe(false)
  })

  it('keeps the list and the other graphs when one repo’s graph fails', async () => {
    const other = { ...repo([pr(3)]), repo: 'acme/other', checkout: { id: 'co2', path: '/work/other' } }
    const f = fakes([repo([pr(1)]), other])
    f.api.graph = vi.fn(async (checkout: string) => {
      if (checkout === 'co') throw new Error('at most 50 branches')
      return { checkout, commits: [], truncated: false }
    })
    const store = createReviewStore(f)
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    expect(store.error()).toBeNull()
    expect(store.loading()).toBe(false)
    expect(store.data()!.repos).toHaveLength(2)
    expect(Object.keys(store.data()!.graphs)).toEqual(['acme/other'])
    expect(store.data()!.graphErrors).toEqual({ 'acme/app': 'at most 50 branches' })
  })

  it('reads nothing after stop', async () => {
    const f = fakes([repo([pr(1)])])
    const store = createReviewStore({ ...f, settleMs: 10 })
    const stop = store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    stop()
    f.emit('task.updated')
    await vi.advanceTimersByTimeAsync(50)
    expect(f.api.review).toHaveBeenCalledTimes(1)
  })
})

describe('createReviewStore graph scope', () => {
  const one = [{ head: 'feat-2', base: 'main' }]

  it('asks for the scoped branches only, and nothing for a repo the scope leaves out', async () => {
    const f = fakes([repo([pr(1), pr(2)])])
    const store = createReviewStore(f)
    store.setScope({ 'acme/app': one })
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.api.graph).toHaveBeenCalledTimes(1)
    expect(f.api.graph).toHaveBeenCalledWith('co', one, expect.anything())
    store.setScope({})
    await vi.advanceTimersByTimeAsync(0)
    expect(f.api.graph).toHaveBeenCalledTimes(1)
    expect(store.data()!.graphs).toEqual({})
  })

  it('reads the graph again when the scope changes, without reading the review again', async () => {
    const f = fakes([repo([pr(1), pr(2)])])
    const store = createReviewStore(f)
    store.setScope({})
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.api.graph).not.toHaveBeenCalled()
    store.setScope({ 'acme/app': one })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.api.review).toHaveBeenCalledTimes(1)
    expect(f.api.graph).toHaveBeenCalledWith('co', one, expect.anything())
    expect(Object.keys(store.data()!.graphs)).toEqual(['acme/app'])
    // The same scope again reads nothing
    store.setScope({ 'acme/app': [...one] })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.api.graph).toHaveBeenCalledTimes(1)
  })

  it('never shows the graph of a wider scope after a narrower one is asked for', async () => {
    const f = fakes([repo([pr(1), pr(2)])])
    const store = createReviewStore(f)
    store.open('th', null)
    await vi.advanceTimersByTimeAsync(0)
    expect(Object.keys(store.data()!.graphs)).toEqual(['acme/app'])
    let release: (g: ScmGraph) => void = () => {}
    ;(f.api.graph as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<ScmGraph>((r) => (release = r)))
    store.setScope({ 'acme/app': one })
    expect(store.graphsLoading()).toBe(true)
    expect(store.data()!.graphs).toEqual({})
    release({ checkout: 'co', commits: [], truncated: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(store.graphsLoading()).toBe(false)
    expect(Object.keys(store.data()!.graphs)).toEqual(['acme/app'])
  })
})
