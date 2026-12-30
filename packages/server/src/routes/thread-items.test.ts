import { describe, it, expect, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'
import express from 'express'
import request from 'supertest'
import { createInMemoryTaskStore, createItemOwnership, createTaskService, type TaskService } from '@sovereign/tasks'
import { createThreadItemRoutes, registerTasksChannel } from './thread-items.js'

function createTestBus() {
  const emitter = new EventEmitter()
  return {
    emit(event: { type: string; timestamp: string; source: string; payload: unknown }) {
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
    async *replay() {},
    history: () => []
  } as any
}

type Watch = {
  id: string
  threadKey: string
  repo: string
  target: { kind: string; number?: number }
  events: string[]
}

describe('thread items API', () => {
  let tasks: TaskService
  let watches: Watch[]
  let told: Array<{ threadId: string; text: string }>
  let app: express.Express
  let bus: ReturnType<typeof createTestBus>
  let ownershipOf: () => ReturnType<typeof createItemOwnership>

  beforeEach(() => {
    bus = createTestBus()
    tasks = createTaskService({ store: createInMemoryTaskStore(), bus })
    watches = []
    told = []
    ownershipOf = () => ownership
    const ownership = createItemOwnership({
      tasks,
      bus,
      watches: {
        list: () => watches,
        move: (id, threadKey) => {
          const w = watches.find((x) => x.id === id)
          if (w) w.threadKey = threadKey
          return Boolean(w)
        },
        unwatch: (id) => {
          const before = watches.length
          watches = watches.filter((w) => w.id !== id)
          return watches.length < before
        }
      },
      // The importer's refusal and its parse error, as the server's importer words them.
      ensureTask: async (input, owner) => {
        const text = typeof input === 'string' ? input : `${input.repo}#${input.number}`
        const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text)
        if (!m) throw new Error(`Not a change/issue refKey: "${text}" (want "owner/name#123")`)
        if (m[2] === '666') throw new Error(`${text} by mallory: author not in forge.trustedAuthors`)
        const n = Number(m[2])
        return (
          await tasks.ensureTask(`github:github.com/${m[1]}#${n}`, {
            name: `Fix ${n}`,
            autoAssign: false,
            sourceThreadId: owner,
            provider: {
              kind: 'change',
              refs: [{ forge: 'github', host: 'github.com', repo: m[1], kind: 'change', id: String(n) }],
              url: `https://github.com/${m[1]}/pull/${n}`,
              status: 'draft',
              checksStatus: 'passing',
              reviewDecision: 'approved',
              unresolvedComments: 0,
              lastPolledAt: new Date().toISOString()
            }
          })
        ).task
      },
      isThread: (id) => id === 'thread-a' || id === 'thread-b',
      parentOf: async () => undefined,
      notify: async (threadId, text) => void told.push({ threadId, text }),
      label: (id) => (id === 'thread-b' ? 'Thread B' : undefined),
      log: () => {}
    })
    ownership.start()
    app = express()
    app.use(express.json())
    app.use(createThreadItemRoutes({ ownership }))
  })

  it('takes an item and lists it with its state, CI, review and watch events', async () => {
    watches.push({ id: 'w1', threadKey: 'thread-b', repo: 'o/r', target: { kind: 'pr', number: 7 }, events: ['ci'] })
    const res = await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#7' })
    expect(res.status).toBe(200)
    expect(res.body.claim).toMatchObject({ owner: 'thread-a', previous: null })
    expect(res.body.items).toEqual([
      expect.objectContaining({
        kind: 'pr',
        repo: 'o/r',
        number: 7,
        title: 'Fix 7',
        state: 'draft',
        checks: 'passing',
        review: 'approved',
        events: ['ci']
      })
    ])
    // The watch another thread made follows the item to its owner.
    expect(watches[0].threadKey).toBe('thread-a')
    const list = await request(app).get('/api/threads/agent:main:thread:thread-a/items')
    expect(list.body.items).toHaveLength(1)
  })

  it('adds the forge activity of each item, and the status line the agent wrote', async () => {
    const seen: Array<[string, number]> = []
    app = express()
    app.use(express.json())
    app.use(
      createThreadItemRoutes({
        ownership: ownershipOf(),
        activity: (repo, number) => {
          seen.push([repo, number])
          return number === 7
            ? { updatedAt: '2026-01-02T00:00:00.000Z', ownActivityAt: '2026-01-01T00:00:00.000Z', mergeable: false }
            : undefined
        }
      })
    )
    const { body } = await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#7' })
    await tasks.update(body.claim.taskId, { transientState: 'Rebasing', sourceThreadId: 'thread-a' })
    await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#8' })
    const list = (await request(app).get('/api/threads/thread-a/items')).body.items
    expect(list.find((i: any) => i.number === 7)).toMatchObject({
      activityAt: '2026-01-02T00:00:00.000Z',
      ownActivityAt: '2026-01-01T00:00:00.000Z',
      mergeable: false,
      transientState: 'Rebasing'
    })
    // An item the caches do not hold has no activity fields
    const other = list.find((i: any) => i.number === 8)
    expect(other.activityAt).toBeUndefined()
    expect(other.transientState).toBeNull()
  })

  it('places each item in the Forge: its node once a sync holds it, and its membrane', async () => {
    const asked: Array<[string, string]> = []
    app = express()
    app.use(express.json())
    app.use(
      createThreadItemRoutes({
        ownership: ownershipOf(),
        forgeNode: {
          changeOf: (repo, number) =>
            number === 7
              ? ({ ref: { forge: 'github', host: 'github.com', repo, kind: 'change', id: '7' } } as any)
              : undefined,
          membraneOf: async (taskId, threadId) => {
            asked.push([taskId, threadId])
            return 'acme'
          }
        }
      })
    )
    await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#7' })
    await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#8' })
    const list = (await request(app).get('/api/threads/thread-a/items')).body.items
    expect(list.find((i: any) => i.number === 7)).toMatchObject({ nodeId: 'github:github.com/o/r#7', membrane: 'acme' })
    // Not synced yet: no node, so the Work tab cannot open its card
    expect(list.find((i: any) => i.number === 8)).toMatchObject({ nodeId: null, membrane: 'acme' })
    expect(asked.every(([, thread]) => thread === 'thread-a')).toBe(true)
  })

  it('gives every item a null node when the server has no Forge', async () => {
    await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#7' })
    const list = (await request(app).get('/api/threads/thread-a/items')).body.items
    expect(list[0]).toMatchObject({ nodeId: null, membrane: null })
  })

  it('lists finished items only when asked with done=1', async () => {
    const { body } = await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#7' })
    const task = (await tasks.get(body.claim.taskId))!
    await tasks.update(task.id, {
      provider: { ...(task.provider as any), status: 'merged' },
      sourceThreadId: 'thread-a'
    })
    await tasks.update(task.id, { state: 'completed', sourceThreadId: 'thread-a' })
    expect((await request(app).get('/api/threads/thread-a/items')).body.items).toEqual([])
    const all = await request(app).get('/api/threads/thread-a/items?done=1')
    expect(all.body.items.map((i: any) => [i.number, i.state])).toEqual([[7, 'merged']])
  })

  it('answers a refusal with its reason', async () => {
    const untrusted = await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#666' })
    expect(untrusted.status).toBe(403)
    expect(untrusted.body.error).toMatch(/author not in forge\.trustedAuthors/)
    const garbled = await request(app).post('/api/threads/thread-a/items').send({ item: 'what' })
    expect(garbled.status).toBe(400)
    expect(garbled.body.error).toMatch(/Not a change\/issue/)
    expect((await request(app).post('/api/threads/thread-a/items').send({})).status).toBe(400)
    expect(await tasks.list()).toHaveLength(0)
  })

  it('moves an item to another thread and tells the old owner', async () => {
    const { body } = await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#7' })
    const id = encodeURIComponent(body.claim.taskId)
    const res = await request(app).post(`/api/threads/thread-a/items/${id}/move`).send({ threadId: 'thread-b' })
    expect(res.status).toBe(200)
    expect(res.body.items).toEqual([])
    expect((await request(app).get('/api/threads/thread-b/items')).body.items).toHaveLength(1)
    expect(told).toEqual([{ threadId: 'thread-a', text: '[Forge] o/r#7 moved to thread Thread B: stop work on it.' }])

    // Only the owner's settings move or release it; an unknown thread is refused.
    expect((await request(app).post(`/api/threads/thread-a/items/${id}/release`)).status).toBe(409)
    const unknown = await request(app).post(`/api/threads/thread-b/items/${id}/move`).send({ threadId: 'nope' })
    expect(unknown.status).toBe(404)
  })

  it('releases an item: unassigned, its watches end', async () => {
    const { body } = await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#7' })
    watches.push({ id: 'w1', threadKey: 'thread-a', repo: 'o/r', target: { kind: 'pr', number: 7 }, events: ['ci'] })
    const uuid = body.claim.taskId.slice('task://'.length)
    const res = await request(app).post(`/api/threads/thread-a/items/${uuid}/release`)
    expect(res.status).toBe(200)
    expect(res.body.items).toEqual([])
    expect(watches).toEqual([])
    expect((await tasks.get(body.claim.taskId))?.threadId).toBeNull()
  })

  it("the 'tasks' channel carries task events", async () => {
    const sent: any[] = []
    const ws = { registerChannel: () => {}, broadcastToChannel: (ch: string, msg: unknown) => sent.push([ch, msg]) }
    const stop = registerTasksChannel(ws as any, bus)
    await request(app).post('/api/threads/thread-a/items').send({ item: 'o/r#7' })
    expect(sent.map(([ch, m]) => [ch, m.type])).toEqual(
      expect.arrayContaining([
        ['tasks', 'task.created'],
        ['tasks', 'task.reassigned']
      ])
    )
    stop()
  })
})
