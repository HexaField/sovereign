import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus, MODEL_LOCKED_CODE, type ModelLock } from '@sovereign/core'
import { createThreadManager } from '@sovereign/threads'
import { createModelLock, localModelRef, routeModelRef, type LocalModelConfig } from './model-lock.js'
import { routeCatalogue } from './harness/route.js'

const config: LocalModelConfig = {
  localLlm: {
    baseUrl: 'http://hub.example:8080/v1',
    model: 'qwen',
    endpoints: [
      { id: 'studio', baseUrl: 'http://hub.example:8080/v1', models: ['qwen', 'gemma'] },
      { id: 'box', baseUrl: 'http://worker.example:8080/v1', models: ['llama'] }
    ]
  } as unknown as LocalModelConfig['localLlm'],
  endpoints: {
    studio: { api: 'openai', baseUrl: 'http://HUB.example:8080/v1/', local: true },
    cloud: { api: 'openai', baseUrl: 'https://api.example.com/v1', local: false }
  }
}
const catalogue = () => routeCatalogue({ localLlm: config.localLlm, endpoints: config.endpoints })

const route = (harness: string, provider: string, version: string) => ({
  harness,
  provider,
  model: version,
  version
})
const qwen = route('local-llm', 'local:studio', 'qwen')
const gemma = route('local-llm', 'local:studio', 'gemma')
const opencodeQwen = route('opencode', 'studio', 'qwen')
const claude = route('claude', 'anthropic', 'claude-model')

describe('local model of a route', () => {
  it('gives two providers on one server the same key', () => {
    const a = routeModelRef(qwen, catalogue(), config)
    const b = routeModelRef(opencodeQwen, catalogue(), config)
    expect(a?.key).toBeDefined()
    expect(b?.key).toBe(a?.key)
    expect(routeModelRef(gemma, catalogue(), config)?.key).not.toBe(a?.key)
  })

  it('uses the server the route names when two servers list the model', () => {
    const twoServers: LocalModelConfig = {
      ...config,
      localLlm: {
        ...config.localLlm,
        endpoints: [
          ...config.localLlm.endpoints,
          { id: 'spare', baseUrl: 'http://spare.example:8080/v1', models: ['qwen'] }
        ]
      }
    }
    const cat = routeCatalogue({ localLlm: twoServers.localLlm, endpoints: twoServers.endpoints })
    expect(routeModelRef(qwen, cat, twoServers)?.baseUrl).toBe('http://hub.example:8080')
    expect(routeModelRef(route('local-llm', 'local:spare', 'qwen'), cat, twoServers)?.baseUrl).toBe(
      'http://spare.example:8080'
    )
  })

  it('has none for a cloud route or a cloud endpoint', () => {
    expect(routeModelRef(claude, catalogue(), config)).toBeUndefined()
    expect(localModelRef({ adapter: 'opencode', endpoint: 'cloud', model: 'qwen' }, config)).toBeUndefined()
    expect(localModelRef({ adapter: 'devin', model: 'swe' }, config)).toBeUndefined()
  })

  it('uses the model the local backend really sends', () => {
    // An unknown id goes to the first server's default model.
    expect(localModelRef({ adapter: 'local-llm', model: 'gone' }, config)?.model).toBe('qwen')
  })
})

describe('model lock', () => {
  let dir: string
  let bus: ReturnType<typeof createEventBus>
  let threads: ReturnType<typeof createThreadManager>
  let lock: ModelLock
  let stopped: string[]

  const open = () => {
    const l = createModelLock({
      dataDir: dir,
      bus,
      threads,
      refOf: (t) => (t.route ? routeModelRef(t.route, catalogue(), config) : undefined),
      refOfRun: (run) => localModelRef(run, config)
    })
    l.onTakeOver(async (id) => {
      stopped.push(id)
    })
    return l
  }
  const thread = (label: string, r = qwen) => {
    const t = threads.create({ label })
    threads.update(t.id, { route: r })
    return t.id
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-lock-'))
    bus = createEventBus(dir)
    threads = createThreadManager(bus, dir)
    stopped = []
    lock = open()
  })

  it('gives a model to the first thread set to it and blocks the next', () => {
    const a = thread('alpha')
    const b = thread('beta')
    expect(lock.blocked(a)).toBeUndefined()
    expect(lock.blocked(b)).toEqual({ model: 'qwen', holder: { id: a, label: 'alpha' } })
    expect(() => lock.claim(b)).toThrow(`qwen is in use by alpha (${a})`)
    expect(() => lock.claim(a)).not.toThrow()
    expect(lock.list()).toEqual([
      {
        model: 'qwen',
        baseUrl: 'http://hub.example:8080',
        holder: { id: a, label: 'alpha' },
        blocked: [{ id: b, label: 'beta' }]
      }
    ])
  })

  it('does not give a model to a thread that was only created: its first turn takes it', () => {
    // As the app creates one: no route or model set, and the harness default points at a local model.
    const bare = createModelLock({
      dataDir: dir,
      bus,
      threads,
      refOf: () => routeModelRef(qwen, catalogue(), config),
      refOfRun: () => undefined
    })
    const a = threads.create({ label: 'alpha' }).id
    expect(bare.list()).toEqual([])
    bare.claim(a)
    expect(bare.list()[0]?.holder.id).toBe(a)
  })

  it('blocks through another provider on the same server', () => {
    thread('alpha')
    const b = thread('beta', opencodeQwen)
    expect(lock.blocked(b)?.holder.label).toBe('alpha')
  })

  it('never locks a cloud route', () => {
    const a = thread('alpha', claude)
    const b = thread('beta', claude)
    lock.claim(a)
    lock.claim(b)
    expect(lock.list()).toEqual([])
  })

  it('reports a refusal on the thread', async () => {
    thread('alpha')
    const b = thread('beta')
    const seen: unknown[] = []
    bus.on('model-lock.refused', (e) => void seen.push(e.payload))
    let code: unknown
    try {
      lock.check(b)
    } catch (err: any) {
      code = err.code
    }
    expect(code).toBe(MODEL_LOCKED_CODE)
    expect(seen).toEqual([{ threadId: b, error: expect.stringContaining('alpha') }])
  })

  it('moves the model on a take-over, stops the holder, and moves it back', async () => {
    const a = thread('alpha')
    const b = thread('beta')
    await lock.takeOver(b)
    expect(stopped).toEqual([a])
    expect(lock.blocked(b)).toBeUndefined()
    expect(lock.blocked(a)?.holder.id).toBe(b)
    await lock.takeOver(a)
    expect(stopped).toEqual([a, b])
    expect(lock.blocked(b)?.holder.id).toBe(a)
  })

  it('releases on a route change, and the waiting thread takes it at its next turn', () => {
    const a = thread('alpha')
    const b = thread('beta')
    threads.update(a, { route: gemma })
    expect(lock.blocked(b)).toBeUndefined()
    lock.claim(b)
    threads.update(a, { route: qwen })
    expect(lock.blocked(a)?.holder.id).toBe(b)
  })

  it('releases when the holder is deleted', () => {
    const a = thread('alpha')
    const b = thread('beta')
    threads.delete(a)
    expect(lock.blocked(b)).toBeUndefined()
    expect(lock.list()).toEqual([])
  })

  it('keeps the holder across a reload', async () => {
    const a = thread('alpha')
    const b = thread('beta')
    await lock.takeOver(b)
    bus = createEventBus(dir)
    threads = createThreadManager(bus, dir)
    const reloaded = open()
    expect(reloaded.blocked(a)?.holder.id).toBe(b)
    expect(reloaded.blocked(b)).toBeUndefined()
  })

  it('says whether a route change would take a held model', () => {
    const a = thread('alpha')
    const b = thread('beta', gemma)
    expect(lock.blockedChange(b, { route: qwen })?.holder.id).toBe(a)
    expect(lock.blockedChange(b, { route: claude })).toBeUndefined()
    // A blocked thread that keeps its model changes nothing.
    const c = thread('gamma')
    expect(lock.blockedChange(c, { route: qwen })).toBeUndefined()
  })

  it('allows a subagent of the holder only', () => {
    const a = thread('alpha')
    const b = thread('beta', claude)
    const run = { adapter: 'local-llm', model: 'qwen' }
    expect(() => lock.checkRun(a, run)).not.toThrow()
    expect(() => lock.checkRun(b, run)).toThrow('alpha')
    expect(() => lock.checkRun(undefined, run)).toThrow('alpha')
    expect(() => lock.checkRun(b, { adapter: 'local-llm', model: 'llama' })).not.toThrow()
  })
})
