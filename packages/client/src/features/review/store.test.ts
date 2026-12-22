import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReviewApi, ReviewPr, ReviewRepo } from './api.js'
import { createReviewStore, type ReviewSocket } from './store.js'

const pr = (number: number, extra: Partial<ReviewPr> = {}): ReviewPr => ({
  taskId: `task://${number}`,
  number,
  title: `PR ${number}`,
  url: '',
  state: 'open',
  checks: null,
  head: `feat-${number}`,
  base: 'main',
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
