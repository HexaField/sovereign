import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { routeAvailability, routeOptions } from '@sovereign/core'
import { defaults } from '@sovereign/config'
import {
  buildRouteContext,
  createAgentRoutes,
  loginsPresent,
  routeCatalogue,
  routeFromProfile,
  routeRun,
  type AgentRoutesConfig
} from './route.js'

let home: string
let dataDir: string
let bin: string
let work: string

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'route-home-'))
  dataDir = path.join(home, 'data')
  bin = path.join(home, 'bin')
  work = path.join(home, 'workspaces', 'proj')
  for (const d of [dataDir, bin, work, path.join(home, '.sovereign', 'notes')]) fs.mkdirSync(d, { recursive: true })
  for (const name of ['devin', 'opencode', 'pi']) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 })
  }
})
afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

const login = (rel: string) => {
  fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true })
  fs.writeFileSync(path.join(home, rel), '{}')
}

function config(over: Partial<AgentRoutesConfig> = {}): AgentRoutesConfig {
  const ab = structuredClone(defaults.agentBackend)
  return {
    providers: ab.providers,
    harnesses: ab.harnesses,
    endpoints: ab.endpoints,
    enabled: ab.enabled,
    defaultHarness: ab.defaultHarness,
    claudeCode: { defaultModel: 'claude-opus-5-5' },
    localLlm: { model: 'qwen3', endpoints: [] },
    subagentDefaults: { harness: 'devin' },
    ...over
  }
}

function routes(cfg: AgentRoutesConfig, secrets: Set<string> = new Set()) {
  return createAgentRoutes({
    config: () => cfg,
    home,
    dataDir,
    hasSecret: (name) => secrets.has(name),
    env: { PATH: bin }
  })
}

describe('routeCatalogue', () => {
  it('adds a provider per local LLM server and per endpoint no provider names', () => {
    const cat = routeCatalogue({
      providers: defaults.agentBackend.providers,
      localLlm: {
        model: 'ignored',
        endpoints: [
          { id: 'studio', label: 'Studio', baseUrl: 'http://192.0.2.10:8080/v1', models: ['org/qwen3-8b', 'gemma'] }
        ]
      },
      endpoints: {
        ...defaults.agentBackend.endpoints,
        lab: { api: 'openai', baseUrl: 'http://192.0.2.11/v1', local: true },
        cloud: { api: 'anthropic', baseUrl: 'https://llm.example/v1', apiKeySecret: 'cloud-key', local: false }
      },
      profiles: { pi: { adapter: 'pi', endpoint: 'lab', model: 'mistral' } }
    })
    expect(cat['local:studio']).toMatchObject({
      label: 'Studio',
      protocol: 'openai',
      credential: { kind: 'local' },
      localLlmEndpoint: 'studio',
      local: true
    })
    expect(cat['local:studio']!.models.map((m) => [m.id, m.label])).toEqual([
      ['org/qwen3-8b', 'qwen3-8b'],
      ['gemma', 'gemma']
    ])
    expect(cat.lab).toMatchObject({ endpoint: 'lab', local: true, credential: { kind: 'local' } })
    expect(cat.lab!.models.map((m) => m.id)).toEqual(['mistral'])
    expect(cat.cloud).toMatchObject({ protocol: 'anthropic', credential: { kind: 'apiKey', secret: 'cloud-key' } })
    // The deepseek endpoint is the catalogue's own deepseek provider: no second one.
    expect(Object.keys(cat).filter((id) => cat[id]!.endpoint === 'deepseek')).toEqual(['deepseek'])
  })

  it('falls back to the flat local model when no servers are listed', () => {
    const cat = routeCatalogue({ localLlm: { model: 'qwen3', endpoints: [] } })
    expect(cat['local:default']!.models[0]!.versions[0]!.id).toBe('qwen3')
  })
})

describe('loginsPresent', () => {
  it('reads presence from the login files or the token env var, never their contents', () => {
    expect(loginsPresent(home, {})).toEqual({ claude: false, devin: false, codex: false })
    login('.local/share/devin/credentials.toml')
    expect(loginsPresent(home, { CLAUDE_CODE_OAUTH_TOKEN: 't' })).toEqual({ claude: true, devin: true, codex: false })
  })
})

describe('buildRouteContext', () => {
  const input = (over: Partial<Parameters<typeof buildRouteContext>[0]> = {}) => ({
    role: 'subagent' as const,
    home,
    dataDir,
    catalogue: routeCatalogue({
      providers: defaults.agentBackend.providers,
      endpoints: defaults.agentBackend.endpoints
    }),
    profiles: defaults.agentBackend.harnesses,
    endpoints: defaults.agentBackend.endpoints,
    hasSecret: () => false,
    logins: {},
    enabledBackends: ['claude-code'],
    pathEnv: bin,
    ...over
  })

  it('marks a folder private inside ~/.sovereign or the data dir', () => {
    expect(buildRouteContext(input({ cwd: work })).privateCwd).toBe(false)
    expect(buildRouteContext(input({ cwd: '~/.sovereign/notes' })).privateCwd).toBe(true)
    expect(buildRouteContext(input({ cwd: dataDir })).privateCwd).toBe(true)
    expect(buildRouteContext(input()).privateCwd).toBe(false)
  })

  it('reports install, enabled, profile and the allowedRoots refusal per harness', () => {
    const { devin: _devin, ...noDevin } = defaults.agentBackend.harnesses
    const ctx = buildRouteContext(input({ profiles: noDevin }))
    expect(ctx.harnesses.devin).toMatchObject({ configured: false })
    expect(ctx.harnesses.claude).toMatchObject({ configured: true, installed: true, enabled: true })
    const c2 = buildRouteContext(input({ cwd: home }))
    expect(c2.harnesses.opencode).toMatchObject({ configured: true, installed: true })
    expect(c2.harnesses.codex).toMatchObject({ configured: false, installed: false })
    expect(c2.harnesses['local-llm']!.enabled).toBe(false)
    expect(c2.harnesses.opencode!.cwdRefusal).toMatch(/not under agentBackend\.harnesses\.opencode\.allowedRoots/)
    expect(buildRouteContext(input({ cwd: work })).harnesses.opencode!.cwdRefusal).toBeUndefined()
    expect(buildRouteContext(input({ enabledBackends: ['local-llm'] })).harnesses['local-llm']!.enabled).toBe(true)
  })

  it('carries only whether each catalogue secret is set', () => {
    const ctx = buildRouteContext(input({ hasSecret: (n) => n === 'deepseek-api-key' }))
    expect(ctx.secrets).toEqual({
      'openai-api-key': false,
      'google-api-key': false,
      'deepseek-api-key': true,
      'openrouter-api-key': false
    })
  })
})

describe('createAgentRoutes', () => {
  it('maps a thread with no stored route from its harness and model', () => {
    const r = routes(config())
    expect(r.current({}, 'thread').route).toEqual({
      harness: 'claude',
      provider: 'anthropic',
      model: 'opus',
      version: 'claude-opus-5-5'
    })
    expect(r.current({ harness: 'claude', model: 'anthropic/claude-sonnet-5' }, 'thread').route).toEqual({
      harness: 'claude',
      provider: 'anthropic',
      model: 'sonnet',
      version: 'claude-sonnet-5'
    })
    expect(r.current({ harness: 'local' }, 'thread').route).toEqual({
      harness: 'local-llm',
      provider: 'local:default',
      model: 'qwen3',
      version: 'qwen3'
    })
    // A model the catalogue does not list is kept, so the picker can show it.
    expect(r.current({ model: 'claude-opus-3' }, 'thread').route).toEqual({
      harness: 'claude',
      provider: 'anthropic',
      model: 'claude-opus-3',
      version: 'claude-opus-3'
    })
    const stored = { harness: 'devin', provider: 'cognition', model: 'adaptive', version: 'adaptive' }
    expect(r.current({ route: stored }, 'thread')).toEqual({ route: stored })
  })

  it('starts the subagent route on the configured default (Devin), marked inherited', () => {
    const r = routes(config())
    expect(r.current({}, 'subagent')).toEqual({
      route: { harness: 'devin', provider: 'cognition', model: 'swe-2', version: 'swe-2-high' },
      inherited: true
    })
    expect(r.current({ subagentHarness: 'claude', subagentModel: 'claude-haiku-4-5-20251001' }, 'subagent')).toEqual({
      route: { harness: 'claude', provider: 'anthropic', model: 'haiku', version: 'claude-haiku-4-5-20251001' }
    })
    // The legacy backend kind maps to its profile.
    expect(r.current({ subagentBackend: 'claude-code' }, 'subagent').route.harness).toBe('claude')
  })

  it('greys Devin with the private-folder reason when the thread works in a private folder', () => {
    login('.local/share/devin/credentials.toml')
    const r = routes(config())
    const route = r.current({}, 'subagent').route
    expect(routeAvailability(route, r.context('subagent', work)).ok).toBe(true)
    const priv = r.context('subagent', path.join(home, '.sovereign', 'notes'))
    expect(routeAvailability(route, priv)).toEqual({
      ok: false,
      level: 'harness',
      reason: 'Private folder: Devin sends code to its own service'
    })
    expect(routeOptions(route, priv, 'harness').find((o) => o.id === 'devin')).toMatchObject({ ok: false })
  })

  it('makes DeepSeek selectable for OpenCode and Pi once the key is set, with no other change', () => {
    const secrets = new Set<string>()
    const r = routes(config(), secrets)
    for (const harness of ['opencode', 'pi']) {
      const route = { harness, provider: 'deepseek', model: 'deepseek-v4-pro', version: 'deepseek-v4-pro' }
      expect(routeAvailability(route, r.context('subagent', work))).toEqual({
        ok: false,
        level: 'provider',
        reason: 'No DeepSeek API key'
      })
    }
    secrets.add('deepseek-api-key')
    for (const harness of ['opencode', 'pi']) {
      const route = { harness, provider: 'deepseek', model: 'deepseek-flash', version: 'deepseek-flash' }
      expect(routeAvailability(route, r.context('subagent', work))).toEqual({ ok: true })
      expect(r.run(route)).toEqual({
        profile: harness,
        adapter: harness,
        model: 'deepseek-flash',
        endpoint: 'deepseek'
      })
    }
  })
})

describe('routeRun', () => {
  const cat = routeCatalogue({ providers: defaults.agentBackend.providers, endpoints: defaults.agentBackend.endpoints })

  it('picks the profile on the provider endpoint, else one without an endpoint', () => {
    const profiles = {
      'pi-lab': { adapter: 'pi' as const, endpoint: 'lab' },
      'pi-ds': { adapter: 'pi' as const, endpoint: 'deepseek' }
    }
    const route = { harness: 'pi', provider: 'deepseek', model: 'deepseek-flash', version: 'deepseek-flash' }
    expect(routeRun(route, profiles, cat)?.profile).toBe('pi-ds')
    expect(routeRun({ ...route, harness: 'codex' }, profiles, cat)).toBeUndefined()
    // Claude Code needs no profile, and talks to no endpoint.
    expect(
      routeRun({ harness: 'claude', provider: 'anthropic', model: 'opus', version: 'claude-opus-5-5' }, {}, cat)
    ).toEqual({
      profile: 'claude',
      adapter: 'claude',
      model: 'claude-opus-5-5'
    })
  })

  it('maps a profile with no model to the harness default', () => {
    const route = routeFromProfile({
      profileName: 'devin',
      profiles: { devin: { adapter: 'devin' } },
      catalogue: cat
    })
    expect(route).toEqual({ harness: 'devin', provider: 'cognition', model: '', version: '' })
  })
})
