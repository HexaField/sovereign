// Thread overview rules: what moves `lastActivity`, and the live state (agent
// working, subagents running) a thread record carries.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import express from 'express'
import request from 'supertest'
import { createEventBus } from '@sovereign/core'
import type { AgentBackend, EventBus } from '@sovereign/core'
import { createThreadManager } from './threads.js'
import { createThreadRoutes } from './routes.js'
import { createEventRouter } from './router.js'
import type { ThreadManager } from './types.js'

const PAST = 1_000_000

describe('thread overview', () => {
  let dataDir: string
  let bus: EventBus
  let tm: ThreadManager
  let updates: Array<{ threadId: string; patch: Record<string, unknown> }>

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-activity-'))
    bus = createEventBus(dataDir)
    tm = createThreadManager(bus, dataDir)
    updates = []
    bus.on('thread.updated', (e) => {
      updates.push(e.payload as (typeof updates)[number])
    })
  })

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  const lastUpdate = () => updates[updates.length - 1]

  const emit = (type: string, payload: Record<string, unknown>) =>
    bus.emit({ type, timestamp: new Date().toISOString(), source: 'test', payload })

  /** A thread whose last real activity was long ago. */
  const quietThread = (label = 'quiet') => {
    const t = tm.create({ label })
    tm.get(t.id)!.lastActivity = PAST
    return t.id
  }

  describe('lastActivity', () => {
    it('does not move on a settings change', () => {
      const id = quietThread()
      tm.update(id, { label: 'renamed' })
      tm.update(id, { contextWindow: 200_000, subagentModel: 'some-model' })
      tm.update(id, { harness: 'codex' })
      expect(tm.get(id)!.lastActivity).toBe(PAST)
    })

    it('does not move when entities are bound or unbound', () => {
      const id = quietThread()
      tm.addEntity(id, { orgId: 'o', projectId: 'p', entityType: 'issue', entityRef: '1' })
      tm.removeEntity(id, 'issue', '1')
      expect(tm.get(id)!.lastActivity).toBe(PAST)
    })

    it('does not move when a forge event is routed to the thread', () => {
      const id = quietThread()
      tm.addEntity(id, { orgId: 'o', projectId: 'p', entityType: 'issue', entityRef: '1' })
      const router = createEventRouter(bus, tm)
      emit('issue.updated', { orgId: 'o', projectId: 'p', id: '1' })
      router.destroy()
      expect(tm.getEvents(id)).toHaveLength(1)
      expect(tm.get(id)!.lastActivity).toBe(PAST)
    })

    it('takes the event time on touch and never goes backwards', () => {
      const id = quietThread()
      tm.touch(id, PAST + 500)
      expect(tm.get(id)!.lastActivity).toBe(PAST + 500)
      updates.length = 0
      tm.touch(id, PAST + 100)
      expect(tm.get(id)!.lastActivity).toBe(PAST + 500)
      expect(updates).toEqual([])
    })

    it('survives a restart unchanged', () => {
      const id = quietThread()
      tm.update(id, { label: 'persist' })
      const reloaded = createThreadManager(createEventBus(dataDir), dataDir)
      expect(reloaded.get(id)!.lastActivity).toBe(PAST)
    })

    it('does not become "now" for a stored thread that has no time', () => {
      fs.writeFileSync(
        path.join(dataDir, 'threads.json'),
        JSON.stringify({
          threads: [
            { id: 'old', label: 'old', createdAt: PAST },
            { id: 'bare', label: 'bare' }
          ]
        })
      )
      const reloaded = createThreadManager(bus, dataDir)
      expect(reloaded.get('old')!.lastActivity).toBe(PAST)
      expect(reloaded.get('bare')!.lastActivity).toBe(0)
    })

    it('is served as stored, whatever a backend says about its session files', async () => {
      const id = quietThread()
      // A restart rewrites session files, so their times say nothing about activity.
      const backend = {
        getActivityMap: async () => new Map([[id, Date.now()]]),
        listSessions: async () => [],
        listSubagents: async () => [],
        getSessionMeta: async () => null
      } as unknown as AgentBackend
      const app = express()
      app.use(createThreadRoutes(tm, (async () => ({})) as never, { backend }))

      const list = await request(app).get('/api/threads')
      expect(list.body.threads[0].lastActivity).toBe(PAST)
    })
  })

  describe('agent working', () => {
    it('follows the turn start and end, and tells clients', () => {
      const id = quietThread()
      emit('chat.turn.started', { threadId: id, via: 'user' })
      expect(tm.get(id)!.agentStatus).toBe('working')
      expect(lastUpdate()).toMatchObject({ threadId: id, patch: { agentStatus: 'working' } })
      emit('chat.turn.ended', { threadId: id, via: 'user', durationMs: 1 })
      expect(tm.get(id)!.agentStatus).toBe('idle')
      expect(lastUpdate()).toMatchObject({ threadId: id, patch: { agentStatus: 'idle' } })
      expect(tm.get(id)!.lastActivity).toBe(PAST)
    })

    it('is never written to the record file, which other readers open directly', () => {
      const id = quietThread()
      emit('chat.turn.started', { threadId: id, via: 'user' })
      emit('subagent.spawned', { threadId: id, parentKey: id, childKey: 'c1' })
      tm.touch(id) // persists mid-turn
      const stored = JSON.parse(fs.readFileSync(path.join(dataDir, 'threads.json'), 'utf-8')).threads
      expect(stored).toEqual([expect.objectContaining({ id, agentStatus: 'idle', runningSubagents: 0 })])
      expect(tm.get(id)).toMatchObject({ agentStatus: 'working', runningSubagents: 1 })
    })

    it('is idle after a restart, even if the stored record says working', () => {
      fs.writeFileSync(
        path.join(dataDir, 'threads.json'),
        JSON.stringify({
          version: 2,
          threads: [{ id: 'old', label: 'old', agentStatus: 'working', runningSubagents: 2 }]
        })
      )
      const reloaded = createThreadManager(createEventBus(dataDir), dataDir)
      expect(reloaded.get('old')).toMatchObject({ agentStatus: 'idle', runningSubagents: 0 })
    })

    it.each(['clear-lock', 'stop'])('tells clients when POST /api/threads/%s resets it', async (route) => {
      const id = quietThread()
      emit('chat.turn.started', { threadId: id, via: 'user' })
      const app = express()
      app.use(express.json())
      app.use(createThreadRoutes(tm, (async () => ({})) as never, {}))

      const res = await request(app).post(`/api/threads/${route}`).send({ sessionKey: id })
      expect(res.body.thread.agentStatus).toBe('idle')
      expect(lastUpdate()).toMatchObject({ threadId: id, patch: { agentStatus: 'idle' } })
      expect(tm.get(id)!.lastActivity).toBe(PAST)
    })
  })

  describe('running subagents', () => {
    it('counts up on spawn and down on completion or failure', () => {
      const id = quietThread()
      emit('subagent.spawned', { threadId: id, parentKey: id, childKey: 'c1' })
      emit('subagent.spawned', { threadId: id, parentKey: id, childKey: 'c2' })
      // A repeated spawn of the same child (a resumed run) counts once.
      emit('subagent.spawned', { threadId: id, parentKey: id, childKey: 'c2' })
      expect(tm.get(id)!.runningSubagents).toBe(2)
      expect(lastUpdate()).toMatchObject({ threadId: id, patch: { runningSubagents: 2 } })
      emit('subagent.completed', { threadId: id, parentKey: id, childKey: 'c1' })
      emit('subagent.failed', { parentKey: id, childKey: 'c2' })
      // An end for a child that was never counted changes nothing.
      emit('subagent.failed', { threadId: id, parentKey: id, childKey: 'unknown' })
      expect(tm.get(id)!.runningSubagents).toBe(0)
      expect(lastUpdate()).toMatchObject({ threadId: id, patch: { runningSubagents: 0 } })
      expect(tm.get(id)!.lastActivity).toBe(PAST)
    })

    it('counts a nested subagent on the thread at the top of its chain', () => {
      const id = quietThread()
      emit('subagent.spawned', { threadId: id, parentKey: id, childKey: 'child' })
      emit('subagent.spawned', { parentKey: 'child', childKey: 'grandchild' })
      expect(tm.get(id)!.runningSubagents).toBe(2)
      emit('subagent.completed', { parentKey: 'child', childKey: 'grandchild' })
      expect(tm.get(id)!.runningSubagents).toBe(1)
    })
  })
})
