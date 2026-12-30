import { describe, it, expect, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import { refKey, type ForgeRef } from '@sovereign/core'
import { createItemOwnership, itemTitle, type ItemRef, type ItemWatch, type ItemOwnership } from './ownership.js'
import { createTaskService, type TaskService } from './service.js'
import { createInMemoryTaskStore } from './store.js'
import type { ChangeProvider, IssueProvider } from './types.js'

function makeBus() {
  const emitter = new EventEmitter()
  const events: Array<{ type: string; payload: any }> = []
  const bus = {
    emit(event: { type: string; timestamp: string; source: string; payload: unknown }) {
      events.push({ type: event.type, payload: event.payload })
      emitter.emit(event.type, event)
    },
    on(type: string, handler: (event: any) => void) {
      emitter.on(type, handler)
      return () => emitter.off(type, handler)
    },
    once(type: string, handler: (event: any) => void) {
      emitter.once(type, handler)
      return () => emitter.off(type, handler)
    },
    async *replay() {
      yield* []
    },
    history() {
      return []
    }
  }
  return { bus: bus as any, events }
}

/** In-memory watches with the shape the PR watch service has. */
function fakeWatches() {
  const all = new Map<string, ItemWatch>()
  let n = 0
  return {
    add(threadKey: string, repo: string, number: number, events: string[] = ['ci']) {
      const w: ItemWatch = { id: `w${++n}`, threadKey, repo, target: { kind: 'pr', number }, events }
      all.set(w.id, w)
      return w
    },
    list: () => [...all.values()],
    move(id: string, threadKey: string) {
      const w = all.get(id)
      if (!w) return false
      w.threadKey = threadKey
      return true
    },
    unwatch: (id: string) => all.delete(id)
  }
}

const settle = () => new Promise((r) => setTimeout(r, 10))
const ref = (number: number): ForgeRef => ({
  forge: 'github',
  host: 'github.com',
  repo: 'o/r',
  kind: 'change',
  id: String(number)
})
const provider = (number: number): ChangeProvider => ({
  kind: 'change',
  refs: [ref(number)],
  url: `https://github.com/o/r/pull/${number}`,
  status: 'open',
  checksStatus: 'unknown',
  reviewDecision: 'unknown',
  unresolvedComments: 0,
  lastPolledAt: new Date().toISOString()
})

const issue = (number: number): IssueProvider => ({
  kind: 'issue',
  refs: [ref(number)],
  url: `https://github.com/o/r/issues/${number}`,
  issueState: 'open',
  lastPolledAt: new Date().toISOString()
})

describe('item ownership', () => {
  let tasks: TaskService
  let events: Array<{ type: string; payload: any }>
  let bus: ReturnType<typeof makeBus>['bus']
  let watches: ReturnType<typeof fakeWatches>
  let told: Array<{ threadId: string; text: string }>
  let untrusted: Set<number>
  let issues: Set<number>
  let ownership: ItemOwnership
  let stop: () => void
  const threads = new Set(['thread-a', 'thread-b'])
  const parents = new Map([['agent:main:subagent:s1', 'agent:main:thread:thread-b']])
  const item = (number: number): ItemRef => ({ repo: 'o/r', number })

  beforeEach(() => {
    const b = makeBus()
    events = b.events
    bus = b.bus
    tasks = createTaskService({ store: createInMemoryTaskStore(), bus: b.bus })
    watches = fakeWatches()
    told = []
    untrusted = new Set()
    issues = new Set()
    ownership = createItemOwnership({
      tasks,
      watches,
      bus: b.bus,
      // Like the importer: an untrusted author's item gets no task; typed input is owner/repo#n.
      async ensureTask(input, owner) {
        let it: ItemRef
        if (typeof input === 'string') {
          const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(input)
          if (!m) throw new Error(`Not a change/issue refKey: "${input}"`)
          it = { repo: m[1], number: Number(m[2]) }
        } else it = input
        if (untrusted.has(it.number)) throw new Error(`o/r#${it.number} by mallory: author not in forge.trustedAuthors`)
        const isIssue = issues.has(it.number)
        const { task } = await tasks.ensureTask(refKey(ref(it.number)), {
          name: isIssue ? `Issue ${it.number}` : `PR #${it.number}`,
          autoAssign: false,
          sourceThreadId: owner,
          provider: isIssue ? issue(it.number) : provider(it.number)
        })
        return task
      },
      isThread: (id) => threads.has(id),
      parentOf: async (key) => parents.get(key),
      notify: async (threadId, text) => void told.push({ threadId, text }),
      label: (id) => (id === 'thread-b' ? 'Thread B' : undefined),
      log: () => {}
    })
    stop = ownership.start()
    return () => stop()
  })

  it('a claim on a free item makes the caller its owner', async () => {
    const w = watches.add('thread-a', 'o/r', 7)
    const result = await ownership.claim(item(7), 'thread-a')
    expect(result).toMatchObject({ owner: 'thread-a', previous: null })
    const task = await tasks.get(result!.taskId)
    expect(task?.threadId).toBe('thread-a')
    expect(task?.state).toBe('in_progress')
    expect(w.threadKey).toBe('thread-a')
    expect(told).toEqual([])
    // The owner change goes out as task.reassigned, the event the Forge refreshes on.
    expect(events.filter((e) => e.type === 'task.reassigned')).toHaveLength(1)
  })

  it('a claim on an owned item moves it and its watches, and tells the old owner once', async () => {
    await ownership.claim(item(7), 'thread-a')
    const a1 = watches.add('thread-a', 'o/r', 7)
    const a2 = watches.add('thread-a', 'O/R', 7)
    const other = watches.add('thread-a', 'o/r', 8)
    const b = watches.add('thread-b', 'o/r', 7)

    const result = await ownership.claim(item(7), 'thread-b')
    expect(result).toMatchObject({ owner: 'thread-b', previous: 'thread-a' })
    expect((await tasks.get(result!.taskId))?.threadId).toBe('thread-b')
    expect([a1, a2, b].map((w) => w.threadKey)).toEqual(['thread-b', 'thread-b', 'thread-b'])
    expect(other.threadKey).toBe('thread-a')
    await settle()
    expect(told).toEqual([{ threadId: 'thread-a', text: '[Forge] o/r#7 moved to thread Thread B: stop work on it.' }])

    // Claiming again as the owner changes nothing and tells no one.
    await ownership.claim(item(7), 'thread-b')
    await settle()
    expect(told).toHaveLength(1)
  })

  it("a subagent's claim goes to its parent thread", async () => {
    const w = watches.add('agent:main:subagent:s1', 'o/r', 7)
    const result = await ownership.claim(item(7), 'agent:main:subagent:s1')
    expect(result).toMatchObject({ owner: 'thread-b', previous: null })
    expect((await tasks.get(result!.taskId))?.threadId).toBe('thread-b')
    expect(w.threadKey).toBe('thread-b')
  })

  it('a caller with no thread above it claims nothing', async () => {
    expect(await ownership.claim(item(7), 'agent:main:subagent:orphan')).toBeUndefined()
    expect(await tasks.list()).toHaveLength(0)
  })

  it("an untrusted author's PR gets no task and no owner; the watch stays the caller's", async () => {
    untrusted.add(9)
    const w = watches.add('thread-a', 'o/r', 9)
    expect(await ownership.claim(item(9), 'thread-a')).toBeUndefined()
    expect(await tasks.list()).toHaveLength(0)
    expect(w.threadKey).toBe('thread-a')
  })

  it('a threadId change from anywhere (task_update, the Forge) moves the watches', async () => {
    const { taskId } = (await ownership.claim(item(7), 'thread-a'))!
    const w = watches.add('thread-a', 'o/r', 7)
    await tasks.update(taskId, { threadId: 'thread-b', sourceThreadId: 'forge' })
    await settle()
    expect(w.threadKey).toBe('thread-b')
    // Only a claim tells the old owner.
    expect(told).toEqual([])
  })

  it.each(['completed', 'cancelled'] as const)('a task set %s ends its watches, with no message', async (state) => {
    const { taskId } = (await ownership.claim(item(7), 'thread-a'))!
    watches.add('thread-a', 'o/r', 7)
    const other = watches.add('thread-a', 'o/r', 8)
    await tasks.update(taskId, { state, sourceThreadId: 'thread-a' })
    await settle()
    expect(watches.list()).toEqual([other])
    expect(told).toEqual([])
  })

  it("a claim on a finished task's item sets no owner", async () => {
    const { taskId } = (await ownership.claim(item(7), 'thread-a'))!
    await tasks.update(taskId, { state: 'completed', sourceThreadId: 'thread-a' })
    expect(await ownership.claim(item(7), 'thread-b')).toBeUndefined()
    expect((await tasks.get(taskId))?.threadId).toBe('thread-a')
  })

  it('a thread lists the PRs and issues it owns, with state, CI, review and the events its watches follow', async () => {
    issues.add(12)
    await ownership.take('o/r#7', 'thread-a')
    await ownership.take('o/r#12', 'thread-a')
    await ownership.take('o/r#8', 'thread-b')
    watches.add('thread-a', 'o/r', 7, ['ci', 'reviews'])
    watches.add('thread-a', 'o/r', 7, ['reviews', 'state'])
    const owned = await ownership.listOwned('thread-a')
    expect(owned).toEqual([
      expect.objectContaining({
        kind: 'issue',
        repo: 'o/r',
        number: 12,
        title: 'Issue 12',
        state: 'open',
        url: 'https://github.com/o/r/issues/12',
        events: []
      }),
      expect.objectContaining({
        kind: 'pr',
        number: 7,
        title: 'PR #7',
        state: 'open',
        checks: 'unknown',
        review: 'unknown',
        taskState: 'in_progress',
        events: ['ci', 'reviews', 'state']
      })
    ])
    expect(owned[0]).not.toHaveProperty('checks')
    expect((await ownership.listOwned('thread-b')).map((o) => o.number)).toEqual([8])
  })

  it('a thread lists only its pending items: merged and closed ones drop out', async () => {
    issues.add(12)
    const pr7 = await ownership.take('o/r#7', 'thread-a')
    await ownership.take('o/r#8', 'thread-a')
    const pr9 = await ownership.take('o/r#9', 'thread-a')
    const issue12 = await ownership.take('o/r#12', 'thread-a')
    const set = (taskId: string, p: ChangeProvider | IssueProvider) =>
      tasks.update(taskId, { provider: p, sourceThreadId: 'thread-a' })
    await set(pr7.taskId, { ...provider(7), status: 'merged' })
    await set(pr9.taskId, { ...provider(9), status: 'draft' })
    await set(issue12.taskId, { ...issue(12), issueState: 'closed' })
    expect((await ownership.listOwned('thread-a')).map((o) => o.number)).toEqual([9, 8])
  })

  it('with done, finished items follow the pending ones, and every item carries its status line', async () => {
    const pr7 = await ownership.take('o/r#7', 'thread-a')
    await ownership.take('o/r#8', 'thread-a')
    await tasks.update(pr7.taskId, { provider: { ...provider(7), status: 'merged' }, sourceThreadId: 'thread-a' })
    const owned = await ownership.listOwned('thread-a', { done: true })
    expect(owned.map((o) => [o.number, o.state])).toEqual([
      [8, 'open'],
      [7, 'merged']
    ])
    expect(owned.every((o) => o.transientState === null)).toBe(true)
  })

  it('take says why no owner was set', async () => {
    untrusted.add(9)
    await expect(ownership.take('o/r#9', 'thread-a')).rejects.toThrow(/author not in forge\.trustedAuthors/)
    await expect(ownership.take('not an item', 'thread-a')).rejects.toThrow(/Not a change\/issue/)
    await expect(ownership.take('o/r#7', 'agent:main:subagent:orphan')).rejects.toThrow(/no thread above it/)
    const { taskId } = await ownership.take('o/r#7', 'thread-a')
    await tasks.update(taskId, { state: 'completed', sourceThreadId: 'thread-a' })
    await expect(ownership.take('o/r#7', 'thread-b')).rejects.toThrow('o/r#7 is completed')
    expect(await tasks.list()).toHaveLength(1)
  })

  it('move hands the item and its watches to another thread, and tells the old owner once', async () => {
    const { taskId } = await ownership.take('o/r#7', 'thread-a')
    const w = watches.add('thread-a', 'o/r', 7)
    expect(await ownership.move(taskId, 'thread-b')).toMatchObject({ owner: 'thread-b', previous: 'thread-a' })
    expect((await tasks.get(taskId))?.threadId).toBe('thread-b')
    expect(w.threadKey).toBe('thread-b')
    await settle()
    expect(told).toEqual([{ threadId: 'thread-a', text: '[Forge] o/r#7 moved to thread Thread B: stop work on it.' }])
    await expect(ownership.move(taskId, 'no-such-thread')).rejects.toThrow('Thread no-such-thread not found')
    await expect(ownership.move('task://missing', 'thread-a')).rejects.toThrow(/not found/)
  })

  it('release leaves the task unassigned and pending, and ends its watches, with no message', async () => {
    const { taskId } = await ownership.take('o/r#7', 'thread-a')
    watches.add('thread-a', 'o/r', 7)
    const other = watches.add('thread-a', 'o/r', 8)
    await ownership.release(taskId)
    const task = await tasks.get(taskId)
    expect(task?.threadId).toBeNull()
    expect(task?.state).toBe('pending')
    expect(watches.list()).toEqual([other])
    expect(await ownership.listOwned('thread-a')).toEqual([])
    await settle()
    expect(told).toEqual([])
  })

  it('a threadId cleared from anywhere ends the watches', async () => {
    const { taskId } = await ownership.take('o/r#7', 'thread-a')
    watches.add('thread-a', 'o/r', 7)
    await tasks.update(taskId, { threadId: null, sourceThreadId: 'forge' })
    await settle()
    expect(watches.list()).toEqual([])
  })

  it("a deleted thread's watches end", async () => {
    await ownership.claim(item(7), 'thread-a')
    watches.add('thread-a', 'o/r', 7)
    const b = watches.add('thread-b', 'o/r', 8)
    bus.emit({ type: 'thread.deleted', timestamp: '', source: 'threads', payload: { threadId: 'thread-a' } })
    await settle()
    expect(watches.list()).toEqual([b])
    expect(told).toEqual([])
  })
})

describe('itemTitle', () => {
  const pr = { repo: 'acme-labs/basket', number: 11 }
  it('drops the task-name prefix of both forms, once, and only when it names the item', () => {
    expect(itemTitle('acme-labs/basket#11 Hold stock', pr)).toBe('Hold stock')
    expect(itemTitle('PR #11: Hold stock', pr)).toBe('Hold stock')
    expect(itemTitle('Issue #11: Hold stock', pr)).toBe('Hold stock')
    expect(itemTitle('PR #11: acme-labs/basket#11 Hold stock', pr)).toBe('acme-labs/basket#11 Hold stock')
    expect(itemTitle('PR #12: Hold stock', pr)).toBe('PR #12: Hold stock')
    expect(itemTitle('Hold #11 stock', pr)).toBe('Hold #11 stock')
  })
})
