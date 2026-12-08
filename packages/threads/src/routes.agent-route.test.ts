// GET/PUT /api/threads/:key/routes: the thread settings' agent routes. The
// service here builds its context by hand (the server's lives in
// agent-backend's harness/route.ts); the check itself is core's routeAvailability.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  createEventBus,
  DEFAULT_ROUTE_PROVIDERS,
  type AgentBackend,
  type AgentRoute,
  type RouteContext,
  type RouteHarness,
  type RouteRole
} from '@sovereign/core'
import { createThreadManager } from './threads.js'
import { createThreadRoutes, type AgentRoutesService } from './routes.js'
import type { ThreadManager } from './types.js'

const ready = { configured: true, installed: true, enabled: true, vendors: [] as string[], logins: [] as string[] }
const harnesses: Record<string, RouteHarness> = {
  claude: {
    ...ready,
    label: 'Claude Code',
    protocols: ['anthropic'],
    credentials: ['login'],
    logins: ['claude'],
    roles: ['thread', 'subagent'],
    remote: false,
    privateOk: true
  },
  devin: {
    ...ready,
    label: 'Devin',
    protocols: [],
    vendors: ['cognition'],
    credentials: ['login'],
    logins: ['devin'],
    roles: ['thread', 'subagent'],
    remote: true
  },
  pi: {
    ...ready,
    label: 'Pi',
    protocols: ['openai', 'anthropic'],
    credentials: ['apiKey', 'local'],
    roles: ['subagent'],
    remote: false,
    needsEndpoint: true
  }
}
const profiles = {
  claude: { adapter: 'claude' },
  devin: { adapter: 'devin', model: 'swe-2-high' },
  pi: { adapter: 'pi', endpoint: 'deepseek' }
}

const opus: AgentRoute = { harness: 'claude', provider: 'anthropic', model: 'opus', version: 'claude-opus-5-5' }
const sonnet: AgentRoute = { harness: 'claude', provider: 'anthropic', model: 'sonnet', version: 'claude-sonnet-5' }
const swe: AgentRoute = { harness: 'devin', provider: 'cognition', model: 'swe-2', version: 'swe-2-high' }
const deepseek: AgentRoute = { harness: 'pi', provider: 'deepseek', model: 'deepseek-flash', version: 'deepseek-flash' }

function stubBackend(kind: AgentBackend['kind']) {
  return {
    kind,
    createSession: vi.fn(async () => 'session-key'),
    getFullHistory: vi.fn(async () => []),
    setSessionModel: vi.fn(async () => {})
  }
}

describe('agent routes API', () => {
  let app: ReturnType<typeof express>
  let tm: ThreadManager
  let claude: ReturnType<typeof stubBackend>
  let acp: ReturnType<typeof stubBackend>
  let bindings: Array<{ threadKey: string; backendKind: string }>
  let bound: { backendKind: string; cwd?: string } | undefined
  let secrets: Record<string, boolean>
  let dataDir: string

  // Devin takes a folder of its own, under one allowed root.
  const allowed = '/home/alex/workspaces'
  let refreshed = 0
  const takesFolder = (profile: string) => profile === 'devin'
  const service: AgentRoutesService = {
    async refresh() {
      refreshed += 1
    },
    folder(thread, run, opts) {
      if (!takesFolder(run.profile)) return undefined
      if (opts?.chosen) {
        return opts.chosen.startsWith(allowed) ? { cwd: opts.chosen } : { error: `Devin cannot work in ${opts.chosen}` }
      }
      return { cwd: thread.cwd ?? `${allowed}/site` }
    },
    folderChoices: (run) => (takesFolder(run.profile) ? ['~/workspaces', '~/workspaces/site'] : []),
    displayFolder: (cwd) => cwd.replace('/home/alex', '~'),
    context(role: RouteRole, cwd: string | undefined): RouteContext {
      return {
        role,
        harnesses,
        providers: DEFAULT_ROUTE_PROVIDERS,
        logins: { claude: true, devin: true },
        secrets,
        endpoints: { deepseek: { api: 'openai', local: false } },
        privateCwd: !!cwd?.includes('/.sovereign/')
      }
    },
    current(thread, role) {
      if (role === 'thread') return { route: thread.route ?? opus }
      return thread.subagentRoute ? { route: thread.subagentRoute } : { route: swe, inherited: true }
    },
    run(route) {
      const profile = Object.keys(profiles).find((n) => profiles[n as keyof typeof profiles].adapter === route.harness)
      return profile ? { profile, model: route.version } : undefined
    }
  }

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-agent-routes-'))
    tm = createThreadManager(createEventBus(dataDir), dataDir)
    claude = stubBackend('claude-code')
    acp = stubBackend('acp')
    bindings = []
    bound = undefined
    secrets = {}
    const byKind: Record<string, unknown> = { 'claude-code': claude, acp }
    const routing = {
      all: () => [],
      default: () => claude,
      forSession: () => claude,
      forKind: (kind: string) => byKind[kind],
      bindThread: (r: { threadKey: string; backendKind: string }) => bindings.push(r),
      lookup: () => bound
    }
    app = express()
    app.use(express.json())
    app.use(
      createThreadRoutes(tm, { forward: () => ({ success: true }) } as any, {
        backend: routing as any,
        harnesses: { profiles: () => profiles },
        agentRoutes: service
      })
    )
  })

  it('GET reads both routes with their availability context', async () => {
    const thread = tm.create({ label: 't' })
    bound = { backendKind: 'claude-code', cwd: '/home/alex/.sovereign/notes' }
    const res = await request(app).get(`/api/threads/${thread.id}/routes`)
    expect(res.status).toBe(200)
    expect(res.body.main.route).toEqual(opus)
    expect(res.body.main.context.role).toBe('thread')
    expect(res.body.subagent).toMatchObject({ route: swe, inherited: true })
    expect(res.body.subagent.context).toMatchObject({ role: 'subagent', privateCwd: true })
  })

  it('PUT refuses an impossible route with the reason, the level and the role, and saves nothing', async () => {
    const thread = tm.create({ label: 't' })
    bound = { backendKind: 'claude-code', cwd: '/home/alex/.sovereign/notes' }
    let res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ subagentRoute: swe })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({
      error: 'Private folder: Devin sends code to its own service',
      level: 'harness',
      role: 'subagent'
    })
    res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ route: deepseek })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'Pi runs subagents only', level: 'harness', role: 'thread' })
    bound = undefined
    res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ subagentRoute: deepseek })
    expect(res.body).toEqual({ error: 'No DeepSeek API key', level: 'provider', role: 'subagent' })
    // One bad route refuses the whole request: the good main route is not saved either.
    res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ route: sonnet, subagentRoute: deepseek })
    expect(res.status).toBe(400)
    res = await request(app)
      .put(`/api/threads/${thread.id}/routes`)
      .send({ route: { ...opus, version: '' } })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/harness, provider, model and version/)
    const stored = tm.get(thread.id)!
    expect(stored.route).toBeUndefined()
    expect(stored.subagentRoute).toBeUndefined()
    expect(stored.subagentHarness).toBeUndefined()
    expect(bindings).toEqual([])
  })

  it('PUT a main route on the bound backend sets the model on the session, without a rebind', async () => {
    const thread = tm.create({ label: 't' })
    bound = { backendKind: 'claude-code' }
    const res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ route: sonnet })
    expect(res.status).toBe(200)
    // The picker reads this answer as it reads GET: the options come with the route.
    expect(res.body.main.route).toEqual(sonnet)
    expect(res.body.main.context.role).toBe('thread')
    expect(res.body.subagent.context.role).toBe('subagent')
    const read = await request(app).get(`/api/threads/${thread.id}/routes`)
    expect({ main: res.body.main, subagent: res.body.subagent }).toEqual(read.body)
    expect(tm.get(thread.id)).toMatchObject({ route: sonnet, harness: 'claude', model: 'claude-sonnet-5' })
    expect(claude.setSessionModel).toHaveBeenCalledWith(thread.id, '', 'claude-sonnet-5')
    expect(bindings).toEqual([])
  })

  it('PUT a main route on another harness rebinds the thread to its backend', async () => {
    const thread = tm.create({ label: 't' })
    bound = { backendKind: 'claude-code' }
    const res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ route: swe })
    expect(res.status).toBe(200)
    expect(tm.get(thread.id)).toMatchObject({ route: swe, harness: 'devin', model: 'swe-2-high' })
    expect(acp.createSession).toHaveBeenCalledWith('t', expect.objectContaining({ harness: 'devin' }))
    expect(bindings).toEqual([{ threadKey: thread.id, sessionKey: thread.id, backendKind: 'acp' }])
  })

  it('GET gives the folder and its choices only for a harness that takes one', async () => {
    const thread = tm.create({ label: 't' })
    const before = refreshed
    let res = await request(app).get(`/api/threads/${thread.id}/routes`)
    expect(res.body.main.folder).toBeUndefined()
    expect(refreshed).toBe(before + 1)
    tm.update(thread.id, { route: swe })
    res = await request(app).get(`/api/threads/${thread.id}/routes`)
    expect(res.body.main.folder).toEqual({ cwd: '~/workspaces/site', choices: ['~/workspaces', '~/workspaces/site'] })
  })

  it('PUT a Devin route stores a folder and starts the session there', async () => {
    const thread = tm.create({ label: 't' })
    bound = { backendKind: 'claude-code', cwd: '/home/alex/.sovereign' }
    const res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ route: swe })
    expect(res.status).toBe(200)
    expect(tm.get(thread.id)?.cwd).toBe('/home/alex/workspaces/site')
    expect(res.body.main.folder.cwd).toBe('~/workspaces/site')
    expect(acp.createSession).toHaveBeenCalledWith('t', expect.objectContaining({ cwd: '/home/alex/workspaces/site' }))
    // Saved with the thread: a restart reads it back.
    expect(createThreadManager(createEventBus(dataDir), dataDir).get(thread.id)?.cwd).toBe('/home/alex/workspaces/site')
  })

  it('PUT a folder alone moves the current route there; a refused folder saves nothing', async () => {
    const thread = tm.create({ label: 't' })
    tm.update(thread.id, { harness: 'devin', route: swe })
    bound = { backendKind: 'acp' }
    let res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ cwd: '/home/alex/workspaces/app' })
    expect(res.status).toBe(200)
    expect(tm.get(thread.id)?.cwd).toBe('/home/alex/workspaces/app')
    expect(bindings).toEqual([])
    res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ cwd: '/home/alex/.sovereign' })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'Devin cannot work in /home/alex/.sovereign', level: 'harness', role: 'thread' })
    expect(tm.get(thread.id)?.cwd).toBe('/home/alex/workspaces/app')
    res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ cwd: 7 })
    expect(res.status).toBe(400)
  })

  it('PATCH {harness} gives the thread a folder; POST creates one in it', async () => {
    const thread = tm.create({ label: 't' })
    const patched = await request(app).patch(`/api/threads/${thread.id}`).send({ harness: 'devin' })
    expect(patched.status).toBe(200)
    expect(tm.get(thread.id)?.cwd).toBe('/home/alex/workspaces/site')
    const posted = await request(app).post('/api/threads').send({ label: 'n', harness: 'devin' })
    expect(posted.status).toBe(201)
    expect(tm.get(posted.body.thread.id)?.cwd).toBe('/home/alex/workspaces/site')
    expect(acp.createSession).toHaveBeenLastCalledWith(
      'n',
      expect.objectContaining({ cwd: '/home/alex/workspaces/site' })
    )
  })

  it('PUT a subagent route sets the subagent harness and model; null returns to the defaults', async () => {
    const thread = tm.create({ label: 't' })
    secrets = { 'deepseek-api-key': true }
    let res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ subagentRoute: deepseek })
    expect(res.status).toBe(200)
    expect(res.body.subagent).toMatchObject({ route: deepseek, inherited: false })
    expect(tm.get(thread.id)).toMatchObject({
      subagentRoute: deepseek,
      subagentHarness: 'pi',
      subagentModel: 'deepseek-flash'
    })
    res = await request(app).put(`/api/threads/${thread.id}/routes`).send({ subagentRoute: null })
    expect(res.status).toBe(200)
    expect(res.body.subagent).toMatchObject({ route: swe, inherited: true })
    const t = tm.get(thread.id)!
    expect([t.subagentRoute, t.subagentHarness, t.subagentModel]).toEqual([undefined, undefined, undefined])
  })

  it('a harness or model set on its own replaces the saved route', async () => {
    const thread = tm.create({ label: 't' })
    bound = { backendKind: 'claude-code' }
    secrets = { 'deepseek-api-key': true }
    await request(app).put(`/api/threads/${thread.id}/routes`).send({ route: sonnet, subagentRoute: deepseek })
    await request(app).patch(`/api/threads/${thread.id}`).send({ subagentModel: 'x' })
    expect(tm.get(thread.id)!.subagentRoute).toBeUndefined()
    expect(tm.get(thread.id)!.route).toEqual(sonnet)
    await request(app).patch(`/api/threads/${thread.id}/model`).send({ model: 'claude-haiku-4-5-20251001' })
    expect(tm.get(thread.id)!.route).toBeUndefined()
  })

  it('stores routes across a restart', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-agent-routes-'))
    const first = createThreadManager(createEventBus(dataDir), dataDir)
    const t = first.create({ label: 't' })
    first.update(t.id, { route: sonnet, subagentRoute: deepseek })
    const second = createThreadManager(createEventBus(dataDir), dataDir)
    expect(second.get(t.id)).toMatchObject({ route: sonnet, subagentRoute: deepseek })
  })

  it('answers 501 when no route service is wired', async () => {
    const bare = express()
    bare.use(express.json())
    bare.use(createThreadRoutes(tm, { forward: () => ({ success: true }) } as any, {}))
    const thread = tm.create({ label: 't' })
    expect((await request(bare).get(`/api/threads/${thread.id}/routes`)).status).toBe(501)
  })
})
