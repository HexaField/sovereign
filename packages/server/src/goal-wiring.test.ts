import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createForgeMetaStore } from '@sovereign/tasks'
import type { GoalModelTarget } from '@sovereign/work-graph'
import { describe, expect, it, vi } from 'vitest'
import {
  startGoalJob,
  createChatCompletionGoalModel,
  createFirstUserMessageReader,
  createGoalEmbeddingPort,
  createRepoCheckouts,
  goalFactsReader
} from './goal-wiring.js'

const target: GoalModelTarget = {
  endpoint: 'hub',
  model: 'qwen-small',
  baseUrl: 'http://10.20.30.5:8080/v1/',
  local: true,
  apiKeySecret: 'hub-key'
}
const request = { target, system: 'SYS', prompt: 'FACTS', maxOutputTokens: 700 }
const reply = (body: unknown, ok = true, status = 200) =>
  ({ ok, status, text: async () => JSON.stringify(body), json: async () => body }) as unknown as Response

describe('createChatCompletionGoalModel', () => {
  it('posts one non-streaming chat completion and reads the text and the token count', async () => {
    const fetchFn = vi.fn(async () =>
      reply({ choices: [{ message: { content: '{"a":1}' } }], usage: { total_tokens: 321 } })
    )
    const model = createChatCompletionGoalModel({ getSecret: () => 'k-1', fetch: fetchFn as never })
    const out = await model.complete(request)
    expect(out).toEqual({ text: '{"a":1}', tokens: 321 })
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://10.20.30.5:8080/v1/chat/completions')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k-1')
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'qwen-small',
      stream: false,
      max_tokens: 700,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'FACTS' }
      ]
    })
  })

  it('sends no key when the endpoint names none, and falls back to an estimate when usage is missing', async () => {
    const fetchFn = vi.fn(async () => reply({ choices: [{ message: { content: 'x'.repeat(40) } }] }))
    const getSecret = vi.fn(() => 'k')
    const model = createChatCompletionGoalModel({ getSecret, fetch: fetchFn as never })
    const out = await model.complete({ ...request, target: { ...target, apiKeySecret: undefined } })
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit]
    expect((init.headers as Record<string, string>).authorization).toBeUndefined()
    expect(getSecret).not.toHaveBeenCalled()
    // 'SYS' + 'FACTS' + the reply, 4 characters a token.
    expect(out.tokens).toBe(Math.ceil((3 + 5 + 40) / 4))
  })

  it('throws on an HTTP error, a missing reply and a timeout', async () => {
    const bad = createChatCompletionGoalModel({
      getSecret: () => '',
      fetch: (async () => reply({ error: 'no' }, false, 500)) as never
    })
    await expect(bad.complete(request)).rejects.toThrow(/500/)
    const empty = createChatCompletionGoalModel({
      getSecret: () => '',
      fetch: (async () => reply({ choices: [] })) as never
    })
    await expect(empty.complete(request)).rejects.toThrow(/no reply/)
    const slow = createChatCompletionGoalModel({
      getSecret: () => '',
      timeoutMs: 5,
      fetch: ((_u: string, init: RequestInit) =>
        new Promise((_r, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as never
    })
    await expect(slow.complete(request)).rejects.toThrow(/aborted/)
  })
})

describe('createGoalEmbeddingPort', () => {
  it('embeds with the search_query prefix and returns the vector', async () => {
    const embed = vi.fn(async () => ({ embedding: [0.1, 0.2], dimensions: 2 }))
    const port = createGoalEmbeddingPort({ embed })
    expect(await port.embed('Ship login')).toEqual([0.1, 0.2])
    expect(embed).toHaveBeenCalledWith('Ship login', 'search_query')
  })
})

describe('createFirstUserMessageReader', () => {
  it('returns the first user turn of the thread, and undefined with no session or no user turn', async () => {
    const turns = [
      { role: 'system', content: 'envelope', timestamp: 1 },
      { role: 'user', content: 'Build the login', timestamp: Date.parse('2026-10-01T00:00:00Z') },
      { role: 'user', content: 'later', timestamp: 3 }
    ]
    const read = createFirstUserMessageReader({
      sessionKeyOf: (id) => (id === 't1' ? 's1' : undefined),
      history: async () => turns
    })
    expect(await read('t1')).toEqual({ text: 'Build the login', at: '2026-10-01T00:00:00.000Z' })
    expect(await read('nope')).toBeUndefined()
    const none = createFirstUserMessageReader({ sessionKeyOf: () => 's', history: async () => [turns[0]!] })
    expect(await none('t1')).toBeUndefined()
  })
})

describe('goalFactsReader', () => {
  it('reads the whole graph (no window) and the open decisions', async () => {
    const graph = vi.fn(async () => ({ nodes: [], edges: [], workstreams: [] }))
    const list = vi.fn(async () => [])
    const facts = await goalFactsReader({ graph, decisions: { list } } as never)('acme')
    expect(graph).toHaveBeenCalledWith('acme', { since: '1970-01-01T00:00:00.000Z' })
    expect(list).toHaveBeenCalledWith('acme', 'open')
    expect(facts).toEqual({ graph: { nodes: [], edges: [], workstreams: [] }, decisions: [] })
  })
})

describe('startGoalJob', () => {
  const setup = (goals: Record<string, unknown>) => {
    const handlers: Record<string, Array<(e: unknown) => void>> = {}
    const bus = {
      on: (type: string, h: (e: unknown) => void) => {
        ;(handlers[type] ??= []).push(h)
        return () => {
          handlers[type] = (handlers[type] ?? []).filter((x) => x !== h)
        }
      },
      emit: vi.fn()
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-'))
    const meta = createForgeMetaStore({ dir, connect: null })
    const deps = {
      bus,
      meta,
      config: { get: () => goals, getSecret: () => '' },
      forge: {
        membranes: () => [],
        config: () => ({ planDirs: [], repos: {} }),
        graph: async () => ({ nodes: [], edges: [], workstreams: [] }),
        decisions: { list: async () => [] }
      },
      scope: { getMembrane: () => undefined, listMembranes: () => [], getOrg: () => undefined, listProjects: () => [] },
      tasks: { get: async () => undefined },
      membranes: { getMembrane: () => undefined, renderContext: () => null },
      firstUserMessage: async () => undefined,
      embed: async () => ({ embedding: [1] }),
      log: () => undefined
    }
    return { handlers, bus, deps, dir }
  }

  it('builds nothing when goals.enabled is false: no listener, no service', () => {
    const { handlers, deps, dir } = setup({ enabled: false })
    expect(startGoalJob(deps as never)).toBeUndefined()
    expect(Object.values(handlers).flat()).toHaveLength(0)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('listens to task.updated only when the host can name the membrane of a task', () => {
    const { handlers, deps, dir } = setup({ enabled: true, debounceMs: 60_000, tokenBudget: 1, maxOutputTokens: 1 })
    startGoalJob(deps as never)!.stop()
    expect(handlers['task.updated'] ?? []).toHaveLength(0)
    const job = startGoalJob({ ...deps, taskMembrane: async () => 'acme' } as never)!
    expect(handlers['task.updated']).toHaveLength(1)
    job.stop()
    expect(handlers['task.updated']).toHaveLength(0)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('listens to forge.updated and goal.changed when goals.enabled is true, and stops cleanly', () => {
    const { handlers, deps, dir } = setup({ enabled: true, debounceMs: 60_000, tokenBudget: 1, maxOutputTokens: 1 })
    const job = startGoalJob(deps as never)
    expect(job).toBeDefined()
    expect(handlers['forge.updated']).toHaveLength(1)
    expect(handlers['goal.changed']).toHaveLength(1)
    job!.stop()
    expect(handlers['forge.updated']).toHaveLength(0)
    expect(handlers['goal.changed']).toHaveLength(0)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('startGoalJob: read side', () => {
  const make = (over: Record<string, unknown> = {}) => {
    const emitted: Array<{ type: string; payload: any }> = []
    const handlers: Record<string, Array<(e: unknown) => void>> = {}
    const bus = {
      on: (type: string, h: (e: unknown) => void) => {
        ;(handlers[type] ??= []).push(h)
        return () => undefined
      },
      emit: (e: { type: string; payload: any }) => emitted.push(e)
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-wiring-read-'))
    const stream = { id: 'a', name: 'Login', membrane: 'acme', memberCount: 0, status: 'active' }
    const job = startGoalJob({
      bus,
      meta: createForgeMetaStore({ dir, connect: null }),
      config: {
        get: (key: string) =>
          key === 'goals'
            ? { enabled: true, debounceMs: 10, tokenBudget: 100_000, maxOutputTokens: 100 }
            : { hub: { baseUrl: 'http://10.20.30.5:8080/v1', local: true } },
        getSecret: () => ''
      },
      forge: {
        membranes: () => [],
        config: () => ({ planDirs: [], repos: {} }),
        graph: async () => ({ nodes: [], edges: [], workstreams: [stream] }),
        decisions: { list: async () => [] }
      },
      scope: { getMembrane: () => undefined, listMembranes: () => [], getOrg: () => undefined, listProjects: () => [] },
      tasks: { get: async () => ({ description: 'Let people sign in.', updatedAt: '2026-10-01T00:00:00Z' }) },
      membranes: { getMembrane: () => undefined, renderContext: () => null },
      firstUserMessage: async () => undefined,
      embed: async () => ({ embedding: [1] }),
      log: () => undefined,
      ...over
    } as never)!
    return { job, emitted, dir }
  }

  it("returns cards with the live intention and Behind, from the job's own read", async () => {
    const { job, dir } = make()
    const cards = await job.cards('acme')
    job.stop()
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({
      title: 'Login',
      behind: true,
      intention: { text: 'Let people sign in.', source: { kind: 'stream', ref: 'a' } }
    })
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('wake asks for one debounced pass of the membrane, and the pass emits goal.state.run', async () => {
    const { job, emitted, dir } = make()
    job.wake('acme')
    await new Promise((r) => setTimeout(r, 80))
    job.stop()
    expect(emitted.filter((e) => e.type === 'goal.state.run').map((e) => e.payload.membrane)).toEqual(['acme'])
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('createRepoCheckouts', () => {
  it('lists the checkouts of a repo that the Forge scope of any membrane finds, by repo name in any case', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-checkouts-'))
    const repo = path.join(root, 'widget')
    fs.mkdirSync(repo)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme-labs/widget.git'], { cwd: repo })
    const scope = {
      getMembrane: (id: string) => (id === 'acme' ? { id, workspaceIds: ['org'] } : undefined),
      listMembranes: () => [],
      getOrg: () => ({ id: 'org', path: root }),
      listProjects: () => [{ id: 'p', name: 'widget', repoPath: repo }]
    }
    const checkouts = createRepoCheckouts({
      forge: {
        membranes: () => ['acme', 'gone'],
        config: () => ({ planDirs: [], repos: { acme: ['acme-labs/widget'] } })
      },
      scope
    } as never)
    expect(checkouts('Acme-Labs/Widget')).toEqual([repo])
    expect(checkouts('acme-labs/other')).toEqual([])
    fs.rmSync(root, { recursive: true, force: true })
  })
})
