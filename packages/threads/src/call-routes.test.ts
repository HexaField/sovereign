// A call thread's create body: its tile URL, and which harness and model run it.

import { describe, it, expect, beforeEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus } from '@sovereign/core'
import { createThreadManager } from './threads.js'
import { createThreadRoutes } from './routes.js'
import type { ThreadManager } from './types.js'

const PROFILES = {
  claude: { adapter: 'claude' },
  local: { adapter: 'local-llm' },
  devin: { adapter: 'devin' },
  opencode: { adapter: 'opencode' },
  pi: { adapter: 'pi' }
}

let dataDir: string
let tm: ThreadManager
let app: ReturnType<typeof express>
let created: Array<{ kind: string; threadKey: string; model?: { model: string }; harness?: string }>
let bound: string[]
let enabled: string[]
let defaults: { harness: string; model: string }

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'call-routes-'))
  tm = createThreadManager(createEventBus(dataDir), dataDir)
  created = []
  bound = []
  enabled = ['claude-code', 'local-llm', 'acp']
  defaults = { harness: 'local', model: 'qwen3-8b' }
  const session = (kind: string) => ({
    kind,
    createSession: async (_label: string, o: any) => {
      created.push({ ...o, kind })
      return o.threadKey
    },
    getFullHistory: async () => [],
    listSubagents: async () => [],
    abort: async () => {}
  })
  const routing = {
    forKind: (kind: string) => (enabled.includes(kind) ? session(kind) : undefined),
    forSession: () => session('local-llm'),
    default: () => session('claude-code'),
    lookup: () => undefined,
    bindThread: (b: { backendKind: string }) => bound.push(b.backendKind),
    all: () => []
  }
  app = express()
  app.use(express.json())
  app.use(
    createThreadRoutes(tm, { forward: () => ({ success: true }) } as any, {
      backend: routing as any,
      harnesses: { profiles: () => PROFILES, endpoints: () => ({}), defaultName: () => 'claude' } as any,
      callDefaults: () => defaults
    })
  )
})

const create = (body: Record<string, unknown>) =>
  request(app)
    .post('/api/threads')
    .send({ label: 'Call', toolProfile: 'call', ephemeral: true, ...body })

describe('tile', () => {
  it.each([
    ['http://127.0.0.1:5830', 'http://127.0.0.1:5830'],
    ['http://localhost:5830/', 'http://localhost:5830'],
    ['http://[::1]:5830', 'http://[::1]:5830']
  ])('accepts %s and stores it on the thread', async (given, stored) => {
    const res = await create({ tile: given })
    expect(res.status).toBe(201)
    expect(res.body.thread.tile).toBe(stored)
    // Survives a restart: it is read back from disk.
    expect(createThreadManager(createEventBus(dataDir), dataDir).get(res.body.thread.id)?.tile).toBe(stored)
  })

  it.each([
    'https://127.0.0.1:5830',
    'http://192.0.2.10:5830',
    'http://example.com',
    'http://127.0.0.1.example.com',
    'http://localhost.example.com',
    'http://user:pw@127.0.0.1:5830',
    'http://127.0.0.1:5830/tile',
    'http://127.0.0.1:5830/?a=1',
    'file:///etc/passwd',
    '127.0.0.1:5830',
    'not a url',
    '',
    5830,
    { url: 'http://127.0.0.1:5830' }
  ])('refuses %j with 400 and creates nothing', async (tile) => {
    const res = await create({ tile })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/tile/)
    expect(tm.list()).toEqual([])
    expect(created).toEqual([])
  })

  it('refuses a tile on a thread that is not a call thread', async () => {
    const res = await request(app).post('/api/threads').send({ label: 'plain', tile: 'http://127.0.0.1:5830' })
    expect(res.status).toBe(400)
    expect(tm.list()).toEqual([])
  })
})

describe('harness and model of a call thread', () => {
  it('takes calls.harness and calls.model when the body names neither', async () => {
    const res = await create({})
    expect(res.status).toBe(201)
    expect(res.body.thread).toMatchObject({ harness: 'local', model: 'qwen3-8b' })
    expect(created).toMatchObject([{ kind: 'local-llm', model: { model: 'qwen3-8b' } }])
  })

  it('reads the defaults at every create', async () => {
    await create({})
    defaults = { harness: 'claude', model: 'claude-haiku-4-5' }
    const res = await create({})
    expect(res.body.thread).toMatchObject({ harness: 'claude', model: 'claude-haiku-4-5' })
    expect(created[1]).toMatchObject({ kind: 'claude-code', model: { model: 'claude-haiku-4-5' } })
  })

  it('does not give the default model to a different harness', async () => {
    const res = await create({ harness: 'claude' })
    expect(res.body.thread.harness).toBe('claude')
    expect(res.body.thread.model).toBeUndefined()
    expect(created[0]).toMatchObject({ kind: 'claude-code', harness: 'claude' })
    expect(created[0].model).toBeUndefined()
  })

  it('takes the harness and model the body names', async () => {
    const res = await create({ harness: 'claude', model: 'claude-opus-4-8' })
    expect(res.body.thread).toMatchObject({ harness: 'claude', model: 'claude-opus-4-8' })
  })

  it('takes the default model for the default harness named outright, or its backend kind', async () => {
    expect((await create({ harness: 'local' })).body.thread.model).toBe('qwen3-8b')
    expect((await create({ backend: 'local-llm' })).body.thread.model).toBe('qwen3-8b')
    expect((await create({ backend: 'claude-code' })).body.thread.model).toBeUndefined()
  })

  it('leaves an ordinary thread alone', async () => {
    const res = await request(app).post('/api/threads').send({ label: 'plain' })
    expect(res.body.thread.model).toBeUndefined()
    expect(created[0]).toMatchObject({ kind: 'claude-code' })
  })

  it.each([[{ harness: 'devin' }], [{ backend: 'acp' }]])('refuses an ACP call thread (%j)', async (body) => {
    const res = await create(body)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/call thread.*cannot be limited/)
    expect(tm.list()).toEqual([])
    expect(created).toEqual([])
  })

  it('refuses an ACP default harness too', async () => {
    defaults = { harness: 'devin', model: '' }
    expect((await create({})).status).toBe(400)
    expect(tm.list()).toEqual([])
  })

  it('still lets an ordinary thread run on Devin', async () => {
    expect((await request(app).post('/api/threads').send({ label: 'x', harness: 'devin' })).status).toBe(201)
  })

  it.each(['opencode', 'pi'])('refuses %s, which cannot run a thread', async (harness) => {
    const res = await create({ harness })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/cannot run a thread/)
  })

  it('refuses an unknown default harness', async () => {
    defaults = { harness: 'nope', model: '' }
    const res = await create({})
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/Unknown harness profile "nope"/)
  })

  it('refuses a harness whose backend is not enabled: it would run on another one', async () => {
    enabled = ['claude-code']
    const res = await create({})
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/not enabled/)
    expect(tm.list()).toEqual([])
  })

  it('refuses to move a call thread to ACP afterwards', async () => {
    const id = (await create({})).body.thread.id
    const patched = await request(app).patch(`/api/threads/${id}`).send({ harness: 'devin' })
    expect(patched.status).toBe(400)
    expect(tm.get(id)?.harness).toBe('local')
    const rebound = await request(app).patch(`/api/threads/${id}/backend`).send({ backend: 'acp' })
    expect(rebound.status).toBe(400)
    expect(bound).toEqual([])
    // Another restricted harness is fine.
    expect((await request(app).patch(`/api/threads/${id}`).send({ harness: 'claude' })).status).toBe(200)
    expect(bound).toEqual(['claude-code'])
  })
})
