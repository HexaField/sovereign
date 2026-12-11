// The model lock across the real layers: thread routes + thread manager + chat
// module/routes + the routing backend and its turn-start check. Only the
// model backend is faked.

import { describe, it, expect, afterEach, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus, type AgentBackend } from '@sovereign/core'
import { createThreadManager, createThreadRoutes } from '@sovereign/threads'
import { createChatModule, createChatRoutes } from '@sovereign/chat'
import {
  createBackend,
  createModelLock,
  createSessionsRegistry,
  localModelRef,
  routeCatalogue,
  routeModelRef,
  routingAsBackend,
  type LocalModelConfig
} from '@sovereign/agent-backend'

const config = {
  localLlm: {
    baseUrl: 'http://hub.example:8080/v1',
    model: 'qwen',
    endpoints: [{ id: 'studio', baseUrl: 'http://hub.example:8080/v1', models: ['qwen', 'gemma'] }]
  },
  endpoints: {}
} as unknown as LocalModelConfig
const qwen = { harness: 'local-llm', provider: 'local:studio', model: 'qwen', version: 'qwen' }

describe('model lock, end to end', () => {
  let dir: string
  let server: Server

  afterEach(() => {
    server?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  function setup() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-lock-e2e-'))
    const bus = createEventBus(dir)
    const threads = createThreadManager(bus, dir)
    const sent: string[] = []
    const aborted: string[] = []
    // A backend whose turns never end by themselves.
    const fake = {
      kind: 'local-llm',
      sendMessage: async (key: string, text: string) => void sent.push(`${key}: ${text}`),
      abort: async (key: string) => void aborted.push(key),
      listSubagents: async () => [],
      createSession: async () => 'session',
      setSessionModel: async () => {},
      status: () => 'connected',
      on: () => {},
      off: () => {}
    } as unknown as AgentBackend
    const lock = createModelLock({
      dataDir: dir,
      bus,
      threads,
      refOf: (t) => {
        const route = t.route ?? (t.model ? { ...qwen, model: t.model, version: t.model } : undefined)
        return route && routeModelRef(route, routeCatalogue(config), config)
      },
      refOfRun: (run) => localModelRef(run, config)
    })
    const routing = createBackend({
      enabled: ['local-llm'],
      default: 'local-llm',
      registry: createSessionsRegistry(dir),
      factories: { 'local-llm': () => fake },
      beforeTurn: (key) => lock.claim(key)
    })
    const backend = routingAsBackend(routing)
    const chat = createChatModule(bus, backend, threads, { dataDir: dir, modelLock: lock })
    const errors: Array<{ threadId: string; error: string }> = []
    chat.chatEvents.on('chat.error', (e) => errors.push(e))

    const app = express()
    app.use(express.json())
    app.use(createChatRoutes(chat, backend, dir))
    app.use(
      createThreadRoutes(threads, { forward: () => ({ success: true }) } as any, {
        backend: routing,
        chatModule: chat,
        modelLock: lock
      })
    )
    server = app.listen(0)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const json = (method: string, url: string, body?: unknown) =>
      fetch(`${base}${url}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    const thread = (label: string) => {
      const t = threads.create({ label })
      threads.update(t.id, { route: qwen })
      return t.id
    }
    return { threads, lock, chat, routing, sent, aborted, errors, json, thread }
  }

  it('refuses a held model, takes it over on confirmation, and blocks the loser from every source', async () => {
    const { chat, routing, sent, aborted, errors, json, thread } = setup()
    const a = thread('alpha')
    const b = thread('beta')

    // Alpha runs a turn and queues a follow-up behind it.
    expect((await json('POST', '/api/chat/send', { threadId: a, message: 'first' })).status).toBe(200)
    await chat.handleSend(a, 'follow up', undefined, { via: 'agent' })

    const refused = await json('POST', '/api/chat/send', { threadId: b, message: 'hello' })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({
      error: `qwen is in use by alpha (${a})`,
      code: 'model_locked',
      model: 'qwen',
      holder: { id: a, label: 'alpha' }
    })
    expect(chat.getQueueSnapshot(b)).toEqual([])
    expect(aborted).toEqual([])

    // A client that asks the user says so with `takeOver: false`: the 409 is enough, the thread gets no error.
    expect((await json('POST', '/api/chat/send', { threadId: b, message: 'hi', takeOver: false })).status).toBe(409)
    expect(errors.map((e) => e.threadId)).toEqual([b])

    const taken = await json('POST', '/api/chat/send', { threadId: b, message: 'hello', takeOver: true })
    expect(taken.status).toBe(200)
    expect(aborted).toEqual([a])
    expect(sent).toContain(`${b}: hello`)
    // Alpha keeps its queued message, and it does not start.
    expect(chat.getQueueSnapshot(a).map((m) => [m.text, m.status])).toEqual([['follow up', 'queued']])
    expect(sent).not.toContain(`${a}: follow up`)

    // A cron-style send and a direct backend send (sessions_send) are refused and visible.
    errors.length = 0
    await expect(chat.handleSend(a, 'cron', undefined, { synthRole: 'system' })).rejects.toThrow('beta')
    await expect(routing.forSession(a).sendMessage(a, 'wake')).rejects.toThrow('beta')
    await vi.waitFor(() => expect(errors.map((e) => e.threadId)).toEqual([a, a]))
    expect(sent).toHaveLength(2)

    // Take back: beta stops and alpha's queued message starts.
    expect((await json('POST', `/api/threads/${a}/take-model`)).status).toBe(200)
    expect(aborted).toEqual([a, b])
    await vi.waitFor(() => expect(sent).toContain(`${a}: follow up`))
  })

  it('refuses a route change onto a held model unless the user takes over', async () => {
    const { threads, lock, aborted, json, thread } = setup()
    const a = thread('alpha')
    const b = threads.create({ label: 'beta' }).id
    threads.update(b, { route: { ...qwen, model: 'gemma', version: 'gemma' } })

    const change = (url: string, body: Record<string, unknown>) => json('PATCH', url, body)
    for (const url of [`/api/threads/${b}`, `/api/threads/${b}/model`]) {
      const refused = await change(url, { model: 'qwen' })
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ code: 'model_locked', holder: { id: a } })
    }
    expect(threads.get(b)?.route?.version).toBe('gemma')
    expect(aborted).toEqual([])

    expect((await change(`/api/threads/${b}/model`, { model: 'qwen', takeOver: true })).status).toBe(200)
    expect(aborted).toEqual([a])
    expect(lock.blocked(a)?.holder.id).toBe(b)
  })

  it('lists locks and releases them when the holder is deleted', async () => {
    const { json, thread } = setup()
    const a = thread('alpha')
    const b = thread('beta')
    const { locks } = (await (await json('GET', '/api/model-locks')).json()) as { locks: unknown[] }
    expect(locks).toMatchObject([{ model: 'qwen', holder: { id: a }, blocked: [{ id: b }] }])
    expect((await json('DELETE', `/api/threads/${a}`)).status).toBe(200)
    expect(((await (await json('GET', '/api/model-locks')).json()) as { locks: unknown[] }).locks).toEqual([])
  })
})
