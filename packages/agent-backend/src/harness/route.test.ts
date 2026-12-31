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
  for (const name of ['devin', 'opencode', 'pi', 'grok']) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 })
  }
  // `agy login --status` exits 0 when signed in; this one is not.
  fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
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
    const none = { claude: false, devin: false, codex: false, grok: false, antigravity: false }
    expect(loginsPresent(home, {})).toEqual(none)
    login('.local/share/devin/credentials.toml')
    login('.grok/auth.json')
    expect(loginsPresent(home, { CLAUDE_CODE_OAUTH_TOKEN: 't' })).toEqual({
      ...none,
      claude: true,
      devin: true,
      grok: true
    })
  })

  it('asks the Antigravity CLI whether it is signed in (its login is in the OS keyring), once a minute', () => {
    const signedIn = path.join(home, 'agy-in')
    fs.mkdirSync(signedIn)
    const calls = path.join(home, 'agy-calls')
    fs.writeFileSync(
      path.join(signedIn, 'agy'),
      `#!/bin/sh\necho "$@" >> '${calls}'\n[ "$1 $2" = "login --status" ]\n`,
      { mode: 0o755 }
    )
    expect(loginsPresent(home, { PATH: bin }).antigravity).toBe(false)
    expect(loginsPresent(home, { PATH: signedIn }).antigravity).toBe(true)
    expect(loginsPresent(home, { PATH: signedIn }).antigravity).toBe(true)
    expect(fs.readFileSync(calls, 'utf8')).toBe('login --status\n')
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
      'gemini-api-key': false,
      'xai-api-key': false,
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

  it('offers Grok Build on its login or the xAI key, and Antigravity on its login or the Gemini key, as threads', () => {
    const secrets = new Set<string>()
    const r = routes(config(), secrets)
    const grok = { harness: 'grok', provider: 'grok', model: 'grok-4.7', version: 'grok-4.7' }
    expect(routeAvailability(grok, r.context('thread', work))).toEqual({
      ok: false,
      level: 'provider',
      reason: 'Not logged in to grok'
    })
    login('.grok/auth.json')
    expect(routeAvailability(grok, r.context('thread', work))).toEqual({ ok: true })
    const agy = { harness: 'antigravity', provider: 'google', model: 'gemini-4-neon', version: 'gemini-4-neon' }
    expect(routeAvailability(agy, r.context('thread', work))).toMatchObject({ reason: 'No Google API key' })
    secrets.add('gemini-api-key')
    expect(routeAvailability(agy, r.context('thread', work))).toEqual({ ok: true })
    expect(routeAvailability({ ...agy, provider: 'antigravity' }, r.context('thread', work))).toMatchObject({
      reason: 'Not logged in to antigravity'
    })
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

  it("gives a vendor's own CLI the API endpoint only on the vendor's API provider; its login needs none", () => {
    const profiles = { grok: { adapter: 'grok' as const }, antigravity: { adapter: 'antigravity' as const } }
    const grok = { harness: 'grok', provider: 'xai', model: 'grok-4.7', version: 'grok-4.7' }
    expect(routeRun(grok, profiles, cat)).toEqual({
      profile: 'grok',
      adapter: 'grok',
      model: 'grok-4.7',
      endpoint: 'xai'
    })
    expect(routeRun({ ...grok, provider: 'grok' }, profiles, cat)).toEqual({
      profile: 'grok',
      adapter: 'grok',
      model: 'grok-4.7'
    })
    const agy = { harness: 'antigravity', provider: 'google', model: 'gemini-4-neon', version: 'gemini-4-neon' }
    expect(routeRun(agy, profiles, cat)?.endpoint).toBe('gemini')
    expect(routeRun({ ...agy, provider: 'antigravity' }, profiles, cat)?.endpoint).toBeUndefined()
  })

  it('maps a Grok or Antigravity profile to its login provider, or to the API its endpoint names', () => {
    const at = (profile: Record<string, unknown>, model: string) =>
      routeFromProfile({ profileName: 'p', profiles: { p: profile as never }, catalogue: cat, model })
    expect(at({ adapter: 'grok' }, 'grok-4.6')).toEqual({
      harness: 'grok',
      provider: 'grok',
      model: 'grok-4.6',
      version: 'grok-4.6'
    })
    expect(at({ adapter: 'grok', endpoint: 'xai' }, 'grok-4.6').provider).toBe('xai')
    expect(at({ adapter: 'antigravity' }, 'gemini-4-neon').provider).toBe('antigravity')
    expect(at({ adapter: 'antigravity', endpoint: 'gemini' }, 'gemini-4-neon').provider).toBe('google')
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

describe('the working folder of a CLI-harness thread', () => {
  const devin = { harness: 'devin', provider: 'cognition', model: 'swe-2', version: 'swe-2-high' }
  const priv = () => path.join(home, '.sovereign', 'notes')
  const dir = (...parts: string[]) => {
    const p = path.join(home, 'workspaces', ...parts)
    fs.mkdirSync(p, { recursive: true })
    return fs.realpathSync(p)
  }
  const withMembrane = (folders: string[], cfg = config()) =>
    createAgentRoutes({
      config: () => cfg,
      home,
      dataDir,
      hasSecret: () => false,
      env: { PATH: bin },
      membraneFolders: (id) => (id === 'personal' ? folders : [])
    })

  it('lets a thread in a private folder pick Devin: it gets a folder under the allowed roots', () => {
    login('.local/share/devin/credentials.toml')
    const r = routes(config())
    expect(routeAvailability(devin, r.context('thread', priv(), {}))).toEqual({ ok: true })
    expect(r.folder({}, { profile: 'devin' }, { sessionCwd: priv() })).toEqual({
      cwd: fs.realpathSync(path.join(home, 'workspaces'))
    })
    // Subagents take their folder from the spawn call: that check is as before.
    expect(routeAvailability(devin, r.context('subagent', priv(), {}))).toMatchObject({ ok: false })
  })

  it("takes the thread's chosen folder, then the session's, then its membrane workspace", () => {
    const repo = dir('acme', 'repo')
    const site = dir('acme', 'site')
    const r = withMembrane([site])
    const run = { profile: 'devin' }
    expect(r.folder({ cwd: repo, membraneId: 'personal' }, run, { sessionCwd: work })).toEqual({ cwd: repo })
    expect(r.folder({ membraneId: 'personal' }, run, { sessionCwd: work })).toEqual({ cwd: fs.realpathSync(work) })
    expect(r.folder({ membraneId: 'personal' }, run, { sessionCwd: priv() })).toEqual({ cwd: site })
  })

  it('never gives Devin a private, data or outside folder, chosen or not', () => {
    const cfg = config()
    cfg.harnesses!.devin = { ...cfg.harnesses!.devin!, allowedRoots: ['~'] }
    const r = routes(cfg)
    for (const chosen of [priv(), path.join(home, '.sovereign'), dataDir]) {
      expect(r.folder({}, { profile: 'devin' }, { chosen }), chosen).toMatchObject({ error: expect.any(String) })
    }
    expect(routes(config()).folder({}, { profile: 'devin' }, { chosen: os.tmpdir() })).toMatchObject({
      error: expect.stringContaining('Devin cannot work in')
    })
  })

  it('greys the harness, in plain words, when no allowed folder exists', () => {
    fs.rmSync(path.join(home, 'workspaces'), { recursive: true })
    expect(routeAvailability(devin, routes(config()).context('thread', priv(), {}))).toEqual({
      ok: false,
      level: 'harness',
      reason: 'Devin has no folder to work in. Add one under ~/workspaces'
    })
  })

  it('lets a local harness stay in a private folder its roots allow, only on a local endpoint', () => {
    const cfg = config()
    cfg.endpoints!.lab = { api: 'openai', baseUrl: 'http://192.0.2.11/v1', local: true }
    cfg.harnesses!.pi = { adapter: 'pi', endpoint: 'deepseek', allowedRoots: ['~/.sovereign', '~/workspaces'] }
    const r = routes(cfg)
    expect(r.folder({}, { profile: 'pi', endpoint: 'lab' }, { sessionCwd: priv() })).toEqual({
      cwd: fs.realpathSync(priv())
    })
    expect(r.folder({}, { profile: 'pi', endpoint: 'deepseek' }, { sessionCwd: priv() })).toEqual({
      cwd: fs.realpathSync(path.join(home, 'workspaces'))
    })
  })

  it('lists the allowed roots and their projects to choose from, and nothing hidden or outside them', () => {
    dir('acme', 'repo', 'src')
    dir('.hidden')
    dir('acme', 'node_modules')
    fs.symlinkSync(path.join(home, '.sovereign'), path.join(home, 'workspaces', 'sneaky'))
    expect(routes(config()).folderChoices({ profile: 'devin' })).toEqual([
      '~/workspaces',
      '~/workspaces/acme',
      '~/workspaces/acme/repo',
      '~/workspaces/proj'
    ])
  })

  it('has no folder for a harness that runs in the session folder', () => {
    expect(routes(config()).folder({}, { profile: 'claude' })).toBeUndefined()
  })
})

describe('the models of an endpoint no provider names', () => {
  const lab = { api: 'openai' as const, baseUrl: 'http://192.0.2.11/v1', local: true }
  const route = { harness: 'pi', provider: 'lab', model: 'qwen3', version: 'qwen3' }
  const withFetch = (fetchImpl: typeof fetch, endpoint: object = lab) => {
    const cfg = config()
    cfg.endpoints!.lab = endpoint as typeof lab
    return createAgentRoutes({
      config: () => cfg,
      home,
      dataDir,
      hasSecret: (n) => n === 'lab-key',
      secret: (n) => (n === 'lab-key' ? 'k1' : undefined),
      env: { PATH: bin },
      fetch: fetchImpl
    })
  }
  const listing = (ids: string[]) => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }))

  it('come from GET <baseUrl>/models, once per cache window', async () => {
    const asked: string[] = []
    const r = withFetch(async (url) => {
      asked.push(String(url))
      return listing(['qwen3'])
    })
    await r.refresh()
    await r.refresh()
    expect(asked).toEqual(['http://192.0.2.11/v1/models'])
    expect(r.catalogue().lab!.models.map((m) => m.id)).toEqual(['qwen3'])
    expect(routeAvailability(route, r.context('thread', work))).toEqual({ ok: true })
  })

  it('send the endpoint key when it has one', async () => {
    let auth: string | undefined
    const r = withFetch(
      async (_url, init) => {
        auth = (init?.headers as Record<string, string>)?.authorization
        return listing(['qwen3'])
      },
      { ...lab, apiKeySecret: 'lab-key' }
    )
    await r.refresh()
    expect(auth).toBe('Bearer k1')
  })

  it('are none, not an error, when the endpoint does not answer', async () => {
    const r = withFetch(async () => {
      throw new Error('ECONNREFUSED')
    })
    await expect(r.refresh()).resolves.toBeUndefined()
    expect(r.catalogue().lab!.models).toEqual([])
    expect(routeAvailability(route, r.context('thread', work))).toEqual({
      ok: false,
      level: 'provider',
      reason: 'No models from lab'
    })
  })
})
