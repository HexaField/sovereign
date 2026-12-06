import { describe, it, expect } from 'vitest'
import { createServedModels, onLocalPort, withServed } from './served-models.js'
import { resolveEndpoint } from './endpoint-resolver.js'
import { createLocalLlmBackend } from './local-llm.js'
import type { EndpointConfig, LocalLlmConfig } from './config.js'
import { localLlmConfigFromStore } from './config.js'
import { createAgentRoutes } from '../harness/route.js'
import { createEndpointModels } from '../harness/endpoint-models.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const main: EndpointConfig = {
  id: 'main',
  baseUrl: 'http://127.0.0.1:9090',
  models: ['old-model'],
  defaultModel: 'old-model',
  overrides: { contextWindow: 100_000, temperature: 0.2 }
}
const other: EndpointConfig = { id: 'other', baseUrl: 'http://192.0.2.7:9090', models: ['far-model'] }

/** A server answering with whatever `running` names. */
function server(running: { model?: string; ctx?: number }) {
  const asked: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input)
    asked.push(url)
    if (!running.model) throw new Error('connection refused')
    const body = url.endsWith('/v1/models')
      ? { data: [{ id: running.model }] }
      : { default_generation_settings: { n_ctx: running.ctx ?? 8192 } }
    return new Response(JSON.stringify(body))
  }) as typeof fetch
  return { asked, fetch: fetchImpl }
}

const managed = (url: string) => onLocalPort(url, [9090])

describe('served models', () => {
  it('manages only servers on this machine and on a listed port', () => {
    expect(managed('http://127.0.0.1:9090')).toBe(true)
    expect(managed('http://localhost:9090/v1')).toBe(true)
    expect(managed('http://127.0.0.1:9091')).toBe(false)
    expect(managed('http://192.0.2.7:9090')).toBe(false)
    expect(managed('not a url')).toBe(false)
  })

  it('takes the served model, keeps the old name as an alias and clamps the context', () => {
    expect(withServed(main, { models: ['new-model'], contextWindow: 8192 })).toEqual({
      ...main,
      models: ['new-model'],
      aliases: ['old-model'],
      defaultModel: 'new-model',
      overrides: { contextWindow: 8192, temperature: 0.2 }
    })
  })

  it('keeps the configured names when the server lists one of them, or does not answer', () => {
    const same = withServed({ ...main, models: ['old-model', 'nick'] }, { models: ['old-model'] })
    expect(same.models).toEqual(['old-model', 'nick'])
    expect(same.aliases).toBeUndefined()
    expect(withServed(main, undefined)).toBe(main)
  })

  it('asks once per cache window, again after invalidate, and never asks other machines', async () => {
    const running = { model: 'new-model' }
    const s = server(running)
    const served = createServedModels({ managed, fetch: s.fetch })
    await served.refresh([main, other])
    await served.refresh([main, other])
    expect(s.asked).toEqual(['http://127.0.0.1:9090/v1/models', 'http://127.0.0.1:9090/props'])
    expect(served.overlay([main, other]).map((e) => e.models)).toEqual([['new-model'], ['far-model']])

    running.model = 'third'
    served.invalidate()
    // The last answer stands until the new one is in.
    expect(served.overlay([main])[0]!.models).toEqual(['new-model'])
    await served.refresh([main])
    expect(served.overlay([main])[0]!.models).toEqual(['third'])
  })

  it('routes a stored old name to the server that had it', () => {
    const cfg = {
      ...localLlmConfigFromStore({ get: () => undefined } as never, '/nonexistent'),
      endpoints: [other, withServed(main, { models: ['new-model'] })]
    } as LocalLlmConfig
    expect(resolveEndpoint('old-model', cfg)).toMatchObject({ id: 'main', model: 'old-model' })
    expect(resolveEndpoint('new-model', cfg)).toMatchObject({ id: 'main' })
    expect(resolveEndpoint('far-model', cfg)).toMatchObject({ id: 'other' })
  })

  it('puts the served model in the local backend list and the route catalogue', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'served-'))
    try {
      const running = { model: 'new-model' }
      const served = createServedModels({ managed, fetch: server(running).fetch })
      const raw = { endpoints: [main], modelsRegistry: path.join(dir, 'none.json') }
      const base = localLlmConfigFromStore({ get: () => raw } as never, dir)
      const config = () => ({ ...base, endpoints: served.overlay(base.endpoints) })
      const refresh = () => served.refresh(base.endpoints)

      const backend = createLocalLlmBackend(config, { dataDir: dir, refreshEndpoints: refresh, enableSemble: false })
      expect(await backend.listAvailableModels!()).toMatchObject({ models: ['new-model'], defaultModel: 'new-model' })

      const endpointModels = createEndpointModels({})
      const routes = createAgentRoutes({
        config: () => ({ localLlm: { model: '', endpoints: served.overlay(base.endpoints) } }),
        home: dir,
        dataDir: dir,
        hasSecret: () => false,
        endpointModels,
        beforeRefresh: refresh
      })
      running.model = 'third'
      served.invalidate()
      await routes.refresh()
      expect(routes.catalogue()['local:main']!.models.map((m) => m.id)).toEqual(['third'])
      await backend.disconnect()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('endpoint model list', () => {
  it('asks again after invalidate', async () => {
    let id = 'a'
    const models = createEndpointModels({
      fetch: (async () => new Response(JSON.stringify({ data: [{ id }] }))) as typeof fetch
    })
    const endpoints = { box: { baseUrl: 'http://127.0.0.1:9090/v1', api: 'openai', local: true } as never }
    await models.refresh(endpoints)
    id = 'b'
    await models.refresh(endpoints)
    expect(models.known()).toEqual({ box: ['a'] })
    models.invalidate()
    await models.refresh(endpoints)
    expect(models.known()).toEqual({ box: ['b'] })
  })
})
