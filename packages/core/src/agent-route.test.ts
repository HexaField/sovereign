import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ROUTE_PROVIDERS,
  findVersion,
  formatRoutePrice,
  repairRoute,
  routeAvailability,
  routeOptions,
  type AgentRoute,
  type RouteCatalogue,
  type RouteContext,
  type RouteHarness
} from './agent-route.js'

const ready = { configured: true, installed: true, enabled: true }

const harnesses: Record<string, RouteHarness> = {
  claude: {
    label: 'Claude Code',
    protocols: ['anthropic'],
    vendors: [],
    credentials: ['login'],
    logins: ['claude'],
    roles: ['thread', 'subagent'],
    remote: false,
    privateOk: true,
    ...ready
  },
  'local-llm': {
    label: 'Local LLM',
    protocols: ['openai'],
    vendors: [],
    credentials: ['local'],
    logins: [],
    roles: ['thread', 'subagent'],
    remote: false,
    needsLocalLlmEndpoint: true,
    ...ready
  },
  devin: {
    label: 'Devin',
    protocols: [],
    vendors: ['cognition'],
    credentials: ['login'],
    logins: ['devin'],
    roles: ['thread', 'subagent'],
    remote: true,
    ...ready
  },
  codex: {
    label: 'Codex',
    protocols: ['openai-responses'],
    vendors: [],
    credentials: ['apiKey', 'local'],
    logins: [],
    roles: ['subagent'],
    remote: false,
    needsEndpoint: true,
    ...ready
  },
  grok: {
    label: 'Grok Build',
    protocols: [],
    vendors: ['xai'],
    credentials: ['login', 'apiKey'],
    logins: ['grok'],
    roles: ['thread', 'subagent'],
    remote: true,
    ...ready
  },
  opencode: {
    label: 'OpenCode',
    protocols: ['openai', 'anthropic'],
    vendors: [],
    credentials: ['apiKey', 'local'],
    logins: [],
    roles: ['subagent'],
    remote: false,
    needsEndpoint: true,
    ...ready
  }
}

const providers: RouteCatalogue = {
  ...DEFAULT_ROUTE_PROVIDERS,
  'local:studio': {
    label: 'Studio',
    protocol: 'openai',
    credential: { kind: 'local' },
    localLlmEndpoint: 'studio',
    local: true,
    models: [{ id: 'qwen', versions: [{ id: 'qwen' }] }]
  }
}

function ctx(over: Partial<RouteContext> = {}): RouteContext {
  return {
    role: 'thread',
    harnesses,
    providers,
    logins: { claude: true, devin: true },
    secrets: { 'deepseek-api-key': true, 'openai-api-key': true },
    endpoints: { deepseek: { api: 'openai', local: false }, openai: { api: 'openai', local: false } },
    privateCwd: false,
    ...over
  }
}

const opus: AgentRoute = { harness: 'claude', provider: 'anthropic', model: 'opus', version: 'claude-opus-5-5' }
const swe: AgentRoute = { harness: 'devin', provider: 'cognition', model: 'swe-2', version: 'swe-2-high' }
const deepseek: AgentRoute = {
  harness: 'opencode',
  provider: 'deepseek',
  model: 'deepseek-v4-pro',
  version: 'deepseek-v4-pro'
}
const reason = (route: AgentRoute, c: RouteContext) => {
  const a = routeAvailability(route, c)
  return a.ok ? 'ok' : `${a.level}: ${a.reason}`
}

describe('routeAvailability', () => {
  it('accepts a route every level allows', () => {
    expect(routeAvailability(opus, ctx())).toEqual({ ok: true })
    expect(routeAvailability(swe, ctx({ role: 'subagent' }))).toEqual({ ok: true })
    expect(routeAvailability(deepseek, ctx({ role: 'subagent' }))).toEqual({ ok: true })
  })

  it('refuses at the harness level: unknown, role, profile, install, off, folder', () => {
    expect(reason({ ...opus, harness: 'nope' }, ctx())).toBe('harness: Unknown harness')
    expect(reason(deepseek, ctx())).toBe('harness: OpenCode runs subagents only')
    const noSub = { ...harnesses, claude: { ...harnesses.claude!, roles: ['thread' as const] } }
    expect(reason(opus, ctx({ role: 'subagent', harnesses: noSub }))).toBe('harness: Claude Code cannot run subagents')
    const off = (h: Partial<RouteHarness>) => ({ ...harnesses, devin: { ...harnesses.devin!, ...h } })
    expect(reason(swe, ctx({ harnesses: off({ configured: false }) }))).toBe(
      'harness: No Devin profile (agentBackend.harnesses)'
    )
    expect(reason(swe, ctx({ harnesses: off({ installed: false }) }))).toBe('harness: Devin is not installed')
    expect(reason(swe, ctx({ harnesses: off({ enabled: false }) }))).toBe(
      'harness: Devin is off (agentBackend.enabled)'
    )
    expect(reason(swe, ctx({ harnesses: off({ cwdRefusal: 'not under allowedRoots' }) }))).toBe(
      'harness: not under allowedRoots'
    )
  })

  it('greys a remote harness in a private folder, and a cloud provider for a harness that is not private-safe', () => {
    expect(reason(swe, ctx({ privateCwd: true }))).toBe('harness: Private folder: Devin sends code to its own service')
    expect(reason(deepseek, ctx({ role: 'subagent', privateCwd: true }))).toBe(
      'provider: Private folder: local models only'
    )
    // Claude Code may work in a private folder; a local model is private by nature.
    expect(routeAvailability(opus, ctx({ privateCwd: true })).ok).toBe(true)
    const local: AgentRoute = { harness: 'local-llm', provider: 'local:studio', model: 'qwen', version: 'qwen' }
    expect(routeAvailability(local, ctx({ privateCwd: true })).ok).toBe(true)
  })

  it('refuses a provider the harness cannot drive', () => {
    expect(reason({ ...opus, provider: 'deepseek' }, ctx())).toBe('provider: Claude Code needs the Anthropic API')
    expect(reason({ ...swe, provider: 'anthropic' }, ctx())).toBe('provider: Devin cannot use Anthropic')
    expect(reason({ ...opus, provider: 'cognition' }, ctx())).toBe('provider: Claude Code cannot use Cognition')
    // Codex speaks only the Responses API: OpenAI has it, DeepSeek does not.
    const codex = { ...deepseek, harness: 'codex' }
    expect(reason(codex, ctx({ role: 'subagent' }))).toBe('provider: Codex needs the OpenAI Responses API')
    const gpt: AgentRoute = { harness: 'codex', provider: 'openai', model: 'gpt-6.1', version: 'gpt-6.1-sol' }
    expect(routeAvailability(gpt, ctx({ role: 'subagent' })).ok).toBe(true)
    expect(reason({ ...deepseek, provider: 'local:studio' }, ctx({ role: 'subagent' }))).toBe(
      'provider: OpenCode needs an endpoint for Studio (agentBackend.endpoints)'
    )
    expect(reason({ ...deepseek, harness: 'local-llm' }, ctx())).toBe('provider: Local LLM cannot use an API key')
    expect(reason({ ...opus, provider: 'unknown' }, ctx())).toBe('provider: Unknown provider')
  })

  it('refuses a missing credential: login or API key', () => {
    expect(reason(opus, ctx({ logins: { devin: true } }))).toBe('provider: Not logged in to claude')
    expect(reason(deepseek, ctx({ role: 'subagent', secrets: {} }))).toBe('provider: No DeepSeek API key')
    // The key appears: the same route becomes available, nothing else changes.
    expect(routeAvailability(deepseek, ctx({ role: 'subagent', secrets: { 'deepseek-api-key': true } })).ok).toBe(true)
  })

  it('refuses a model or version the catalogue does not list, or the harness cannot run', () => {
    expect(reason({ ...opus, model: 'gpt' }, ctx())).toBe('model: Not in the catalogue')
    expect(reason({ ...opus, version: 'claude-opus-4' }, ctx())).toBe('version: Not in the catalogue')
    const empty = { ...providers, anthropic: { ...providers.anthropic!, models: [{ id: 'opus', versions: [] }] } }
    expect(reason(opus, ctx({ providers: empty }))).toBe('model: No versions listed')
    const only = { ...harnesses, devin: { ...harnesses.devin!, versions: ['swe-2-high'] } }
    expect(routeAvailability(swe, ctx({ harnesses: only })).ok).toBe(true)
    expect(reason({ ...swe, version: 'swe-2-max' }, ctx({ harnesses: only }))).toBe('version: Devin cannot run Max')
    // A model is greyed when none of its versions can run.
    expect(routeAvailability({ ...swe, model: 'adaptive' }, ctx({ harnesses: only }), 'model')).toEqual({
      ok: false,
      level: 'model',
      reason: 'Devin cannot run Adaptive'
    })
  })

  it('checks only down to the level asked', () => {
    expect(routeAvailability({ ...opus, model: 'gpt' }, ctx(), 'provider').ok).toBe(true)
  })
})

describe('routeOptions and repairRoute', () => {
  it('lists the full catalogue at each level, greying what cannot be chosen', () => {
    const h = routeOptions(opus, ctx({ privateCwd: true }), 'harness')
    expect(h.map((o) => o.id)).toEqual(Object.keys(harnesses))
    expect(h.find((o) => o.id === 'devin')).toMatchObject({
      ok: false,
      reason: 'Private folder: Devin sends code to its own service'
    })
    expect(h.find((o) => o.id === 'codex')).toMatchObject({ ok: false, reason: 'Codex runs subagents only' })
    const p = routeOptions(swe, ctx(), 'provider')
    expect(p.map((o) => o.id)).toEqual(Object.keys(providers))
    expect(p.filter((o) => o.ok).map((o) => o.id)).toEqual(['cognition'])
  })

  it('moves lower choices that became unavailable to the first available one', () => {
    const c = ctx({ role: 'subagent' })
    // Devin → OpenCode: Cognition is not OpenCode's, so provider, model and version move.
    expect(repairRoute({ ...swe, harness: 'opencode' }, c, 'harness')).toEqual({
      harness: 'opencode',
      provider: 'openai',
      model: 'gpt-6',
      version: 'gpt-6-astra'
    })
    // A choice that stays available is kept.
    expect(repairRoute({ ...deepseek, model: 'deepseek-flash' }, c, 'model')).toEqual({
      ...deepseek,
      model: 'deepseek-flash',
      version: 'deepseek-flash'
    })
    expect(repairRoute(opus, ctx(), 'harness')).toEqual(opus)
  })

  it('with nothing available, moves to a choice only a missing key or login stops, so its reason can be fixed', () => {
    const noKeys = ctx({ role: 'subagent', secrets: {}, endpoints: { deepseek: { api: 'openai', local: false } } })
    const next = repairRoute({ ...swe, harness: 'opencode' }, noKeys, 'harness')
    expect(next).toEqual({ ...deepseek })
    expect(reason(next, noKeys)).toBe('provider: No DeepSeek API key')
  })

  it('keeps the current choice when nothing at its level is available', () => {
    const none = repairRoute({ ...opus, harness: 'claude' }, ctx({ logins: {} }), 'harness')
    expect(none.provider).toBe('anthropic')
  })
})

describe('catalogue helpers', () => {
  it('finds a version, preferring the provider asked', () => {
    expect(findVersion(providers, 'swe-2-high')).toEqual({ provider: 'cognition', model: 'swe-2' })
    expect(findVersion(providers, 'nope')).toBeUndefined()
  })

  it('formats prices', () => {
    expect(formatRoutePrice({ inPerM: 1.32, outPerM: 3.96 })).toBe('$1.32 / $3.96 per M')
    expect(formatRoutePrice({ inPerM: 0, outPerM: 0 })).toBe('free')
    expect(formatRoutePrice({ monthly: 20 })).toBe('$20 / month')
    expect(formatRoutePrice({ note: 'subscription' })).toBe('subscription')
    expect(formatRoutePrice(undefined)).toBe('')
  })

  it('seeds DeepSeek on its OpenAI-compatible API with the deepseek-api-key secret', () => {
    expect(DEFAULT_ROUTE_PROVIDERS.deepseek).toMatchObject({
      protocol: 'openai',
      credential: { kind: 'apiKey', secret: 'deepseek-api-key' },
      endpoint: 'deepseek'
    })
    expect(DEFAULT_ROUTE_PROVIDERS.deepseek!.models.map((m) => m.versions[0]!.id)).toEqual([
      'deepseek-v4-pro',
      'deepseek-flash'
    ])
  })
})

describe('Gemini and Grok', () => {
  const grokLogin: AgentRoute = { harness: 'grok', provider: 'grok', model: 'grok-4.7', version: 'grok-4.7' }
  const grokKey: AgentRoute = { ...grokLogin, provider: 'xai' }

  it("lets a vendor's own CLI use the vendor's API provider with its key, beside its login", () => {
    const c = ctx({ logins: { grok: true }, secrets: { 'xai-api-key': true } })
    expect(routeAvailability(grokLogin, c)).toEqual({ ok: true })
    expect(routeAvailability(grokKey, c)).toEqual({ ok: true })
    expect(reason(grokKey, ctx({ logins: { grok: true } }))).toBe('provider: No xAI API key')
    expect(reason(grokLogin, ctx({ secrets: { 'xai-api-key': true } }))).toBe('provider: Not logged in to grok')
    // Another vendor's API stays out of reach; OpenCode reaches xAI as an OpenAI-compatible API.
    expect(reason({ ...grokKey, provider: 'deepseek' }, c)).toBe('provider: Grok Build cannot use DeepSeek')
    const opencode = { ...grokKey, harness: 'opencode' }
    expect(
      routeAvailability(
        opencode,
        ctx({ role: 'subagent', secrets: { 'xai-api-key': true }, endpoints: { xai: { api: 'openai', local: false } } })
      )
    ).toEqual({ ok: true })
  })

  it('seeds the Gemini and xAI APIs and the Antigravity and Grok logins, priced per M tokens', () => {
    const versions = (id: string) =>
      DEFAULT_ROUTE_PROVIDERS[id]!.models.flatMap((m) => m.versions.map((v) => [v.id, v.price ?? null]))
    expect(DEFAULT_ROUTE_PROVIDERS.google).toMatchObject({
      protocol: 'openai',
      vendor: 'google',
      credential: { kind: 'apiKey', secret: 'gemini-api-key' },
      endpoint: 'gemini'
    })
    expect(versions('google')).toEqual([
      ['gemini-4-neon', { inPerM: 3, outPerM: 15 }],
      ['gemini-4-carbon', { inPerM: 4, outPerM: 20 }],
      ['gemini-helium', { inPerM: 1.5, outPerM: 7.5 }],
      ['gemini-3.8-flash', { inPerM: 1.5, outPerM: 7.5 }],
      ['gemini-3.5-flash-lite', { inPerM: 0.3, outPerM: 2.5 }]
    ])
    expect(DEFAULT_ROUTE_PROVIDERS.xai).toMatchObject({
      protocol: 'openai',
      vendor: 'xai',
      credential: { kind: 'apiKey', secret: 'xai-api-key' },
      endpoint: 'xai'
    })
    expect(versions('xai')).toEqual([
      ['grok-4.7', { inPerM: 2, outPerM: 6 }],
      ['grok-4.6', { inPerM: 2, outPerM: 6 }],
      ['grok-4.3', { inPerM: 1.25, outPerM: 2.5 }],
      ['grok-4.20-0309-reasoning', { inPerM: 1.25, outPerM: 2.5 }],
      ['grok-4.20-0309-non-reasoning', { inPerM: 1.25, outPerM: 2.5 }]
    ])
    expect(DEFAULT_ROUTE_PROVIDERS.grok).toMatchObject({
      protocol: 'vendor',
      vendor: 'xai',
      credential: { kind: 'login', login: 'grok' },
      price: { note: 'subscription' }
    })
    expect(DEFAULT_ROUTE_PROVIDERS.antigravity).toMatchObject({
      protocol: 'vendor',
      vendor: 'google',
      credential: { kind: 'login', login: 'antigravity' },
      price: { note: 'subscription' }
    })
    // The logins run the models the CLIs offer (Antigravity 1.6.7's model option; Grok Build's model list).
    expect(versions('grok')).toEqual([
      ['grok-4.7', null],
      ['grok-4.6', null],
      ['grok-4.5', null]
    ])
    expect(versions('antigravity')).toEqual([
      ['gemini-4-neon', null],
      ['gemini-4-carbon', null],
      ['gemini-4-hydrogen', null],
      ['gemini-3.8-flash', null]
    ])
  })
})
