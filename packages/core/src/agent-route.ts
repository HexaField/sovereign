// Agent routes: what a thread (or its subagents) runs on, as four separate
// choices — harness → provider → model → version — plus the one pure check of
// whether a route can run. Server and client share this file: the server
// builds the context (credentials present, the thread's folder, the harness
// profiles) and the client renders the options from it. No secret values ever
// enter a context: only whether a named secret or login exists.

/** Who runs on the route: the thread itself, or the subagents it spawns. */
export type RouteRole = 'thread' | 'subagent'

/** The four choices, top to bottom. A lower choice depends on the ones above. */
export type RouteLevel = 'harness' | 'provider' | 'model' | 'version'
export const ROUTE_LEVELS: readonly RouteLevel[] = ['harness', 'provider', 'model', 'version']

export interface AgentRoute {
  /** A harness adapter id: `claude`, `local-llm`, `devin`, `codex`, `opencode`, `pi`. */
  harness: string
  /** A provider id in the catalogue (`agentBackend.providers`, plus local endpoints). */
  provider: string
  /** A model id within the provider. */
  model: string
  /** A version id within the model: the id the harness passes to the provider. */
  version: string
}

/**
 * The wire protocol a provider speaks: the Anthropic Messages API, the OpenAI
 * chat completions API (`openai`, what OpenAI-compatible servers offer) or
 * OpenAI's Responses API (`openai-responses`, all Codex speaks). `vendor` is a
 * provider only its own harness can drive (Cognition's models run only in Devin).
 */
export type RouteProtocol = 'anthropic' | 'openai' | 'openai-responses' | 'vendor'

/** A protocol a harness talks. */
export type RouteWireProtocol = Exclude<RouteProtocol, 'vendor'>

const PROTOCOL_NAMES: Record<RouteWireProtocol, string> = {
  anthropic: 'the Anthropic API',
  openai: 'an OpenAI-compatible API',
  'openai-responses': 'the OpenAI Responses API'
}

/** How a provider is paid for and reached. */
export type RouteCredential =
  /** A subscription login a CLI holds (`claude`, `devin`). */
  | { kind: 'login'; login: string }
  /** An API key, by secret name in the secret store; never the key itself. */
  | { kind: 'apiKey'; secret: string }
  /** No credential: the requests stay on the user's machines. */
  | { kind: 'local' }

export type RouteCredentialKind = RouteCredential['kind']

/** Price in US dollars: per million tokens in and out, or a monthly plan. */
export interface RoutePrice {
  inPerM?: number
  outPerM?: number
  monthly?: number
  /** Short words for a plan with no per-token price (`subscription`, `free`). */
  note?: string
}

export interface RouteVersion {
  id: string
  label?: string
  price?: RoutePrice
}

export interface RouteModel {
  id: string
  label?: string
  versions: RouteVersion[]
}

export interface RouteProvider {
  label?: string
  protocol: RouteProtocol
  /** Other protocols it also speaks (OpenAI: `openai-responses` beside `openai`). */
  protocols?: RouteWireProtocol[]
  /** The vendor behind it. For `protocol: 'vendor'` a harness must name it (default: the provider id); for a
   *  wire protocol a harness that names it may drive the provider too (a vendor's own CLI on its API key). */
  vendor?: string
  credential: RouteCredential
  /** An `agentBackend.endpoints` name: how a harness that talks to an endpoint reaches it. */
  endpoint?: string
  /** A `localLlm.endpoints` id: the local LLM backend's server for these models. */
  localLlmEndpoint?: string
  /** True when a request never leaves the user's machines. */
  local?: boolean
  /** Applies to every version that names no price. */
  price?: RoutePrice
  models: RouteModel[]
}

/** Provider id → provider. Config `agentBackend.providers`, plus providers derived from local endpoints. */
export type RouteCatalogue = Record<string, RouteProvider>

/** What a harness can drive. Each harness adapter declares one. */
export interface HarnessRouteCapability {
  label: string
  /** Wire protocols it can talk (with a provider of that protocol). */
  protocols: RouteWireProtocol[]
  /** Vendor-only providers it can drive. */
  vendors: string[]
  /** Credential kinds it can use. */
  credentials: RouteCredentialKind[]
  /** Login ids it can use, for `credential.kind: 'login'`. */
  logins: string[]
  roles: RouteRole[]
  /** Calls a service of its own whatever the provider: never works in a private folder. */
  remote: boolean
  /** May work in a private folder whatever the provider (Claude Code). */
  privateOk?: boolean
  /** Reaches a provider only through an `agentBackend.endpoints` entry. */
  needsEndpoint?: boolean
  /** Reaches a provider only through a `localLlm.endpoints` entry. */
  needsLocalLlmEndpoint?: boolean
  /** Version ids it can run; unset: any the provider lists. */
  versions?: string[]
}

/** A harness as it stands on this server. */
export interface RouteHarness extends HarnessRouteCapability {
  /** A harness profile with this adapter exists (Claude Code always does). */
  configured: boolean
  /** Its CLI was found. */
  installed: boolean
  /** Its backend is on (the local LLM backend needs `agentBackend.enabled`). */
  enabled: boolean
  /** The harness has no folder it may work in (outside the profile's `allowedRoots`): the refusal. */
  cwdRefusal?: string
  /** Whether this harness's own folder is private, where it differs from the thread's (a CLI-harness thread
   *  picks its working folder). */
  privateCwd?: boolean
}

export interface RouteContext {
  role: RouteRole
  /** By harness id, in display order. */
  harnesses: Record<string, RouteHarness>
  providers: RouteCatalogue
  /** Login id → a login is present. */
  logins: Record<string, boolean>
  /** Secret name → set in the secret store. Only names the catalogue uses. */
  secrets: Record<string, boolean>
  /** `agentBackend.endpoints` names that exist, with what the check needs. */
  endpoints: Record<string, { api: 'openai' | 'anthropic'; local: boolean }>
  /** The thread's folder is private (`~/.sovereign`, Sovereign's data or config dir). */
  privateCwd: boolean
}

export type RouteAvailability = { ok: true } | { ok: false; level: RouteLevel; reason: string }

const OK: RouteAvailability = { ok: true }
const no = (level: RouteLevel, reason: string): RouteAvailability => ({ ok: false, level, reason })

const label = (x: { label?: string } | undefined, id: string) => x?.label ?? id

function harnessCheck(route: AgentRoute, ctx: RouteContext): RouteAvailability {
  const h = ctx.harnesses[route.harness]
  if (!h) return no('harness', 'Unknown harness')
  if (!h.roles.includes(ctx.role)) {
    return no('harness', ctx.role === 'thread' ? `${h.label} runs subagents only` : `${h.label} cannot run subagents`)
  }
  if (!h.configured) return no('harness', `No ${h.label} profile (agentBackend.harnesses)`)
  if (!h.installed) return no('harness', `${h.label} is not installed`)
  if (!h.enabled) return no('harness', `${h.label} is off (agentBackend.enabled)`)
  if ((h.privateCwd ?? ctx.privateCwd) && h.remote)
    return no('harness', `Private folder: ${h.label} sends code to its own service`)
  if (h.cwdRefusal) return no('harness', h.cwdRefusal)
  return OK
}

function providerCheck(route: AgentRoute, ctx: RouteContext): RouteAvailability {
  const h = ctx.harnesses[route.harness]!
  const p = ctx.providers[route.provider]
  if (!p) return no('provider', 'Unknown provider')
  const pl = label(p, route.provider)
  if (p.protocol === 'vendor') {
    if (!h.vendors.includes(p.vendor ?? route.provider)) return no('provider', `${h.label} cannot use ${pl}`)
  } else {
    const speaks = [p.protocol, ...(p.protocols ?? [])]
    const ownVendor = p.vendor !== undefined && h.vendors.includes(p.vendor)
    if (!ownVendor && !h.protocols.some((proto) => speaks.includes(proto))) {
      const needs = h.protocols.map((proto) => PROTOCOL_NAMES[proto]).join(' or ')
      return no('provider', needs ? `${h.label} needs ${needs}` : `${h.label} cannot use ${pl}`)
    }
  }
  const cred = p.credential
  if (!h.credentials.includes(cred.kind)) {
    const what = cred.kind === 'login' ? 'a login' : cred.kind === 'apiKey' ? 'an API key' : 'a local server'
    return no('provider', `${h.label} cannot use ${what}`)
  }
  if (cred.kind === 'login' && !h.logins.includes(cred.login)) {
    return no('provider', `${h.label} cannot use the ${cred.login} login`)
  }
  if (h.needsLocalLlmEndpoint && !p.localLlmEndpoint) return no('provider', `${h.label} runs local models only`)
  if (h.needsEndpoint && !(p.endpoint && ctx.endpoints[p.endpoint])) {
    return no('provider', `${h.label} needs an endpoint for ${pl} (agentBackend.endpoints)`)
  }
  if (cred.kind === 'login' && !ctx.logins[cred.login]) return no('provider', `Not logged in to ${cred.login}`)
  if (cred.kind === 'apiKey' && !ctx.secrets[cred.secret]) return no('provider', `No ${pl} API key`)
  if (p.models.length === 0) return no('provider', `No models from ${pl}`)
  if ((h.privateCwd ?? ctx.privateCwd) && !h.privateOk && !p.local)
    return no('provider', 'Private folder: local models only')
  return OK
}

function versionCheck(route: AgentRoute, version: RouteVersion, ctx: RouteContext): RouteAvailability {
  const h = ctx.harnesses[route.harness]!
  if (h.versions && !h.versions.includes(version.id)) {
    return no('version', `${h.label} cannot run ${label(version, version.id)}`)
  }
  return OK
}

function modelOf(route: AgentRoute, ctx: RouteContext): RouteModel | undefined {
  return ctx.providers[route.provider]?.models.find((m) => m.id === route.model)
}

/**
 * Whether `route` can run in `ctx`, checked top-down through `upTo` (default:
 * every level). The first refusal wins, with the level it belongs to. A model
 * is available when one of its versions is.
 */
export function routeAvailability(
  route: AgentRoute,
  ctx: RouteContext,
  upTo: RouteLevel = 'version'
): RouteAvailability {
  const depth = ROUTE_LEVELS.indexOf(upTo)
  const h = harnessCheck(route, ctx)
  if (!h.ok || depth < 1) return h
  const p = providerCheck(route, ctx)
  if (!p.ok || depth < 2) return p
  const model = modelOf(route, ctx)
  if (!model) return no('model', 'Not in the catalogue')
  if (model.versions.length === 0) return no('model', 'No versions listed')
  if (depth < 3) {
    const checks = model.versions.map((v) => versionCheck(route, v, ctx))
    const fine = checks.find((c) => c.ok)
    if (fine) return OK
    const first = checks[0] as { ok: false; reason: string }
    return no('model', first.reason)
  }
  const version = model.versions.find((v) => v.id === route.version)
  if (!version) return no('version', 'Not in the catalogue')
  return versionCheck(route, version, ctx)
}

export interface RouteOption {
  id: string
  label: string
  ok: boolean
  /** Why the option cannot be chosen (tooltip). */
  reason?: string
  price?: RoutePrice
}

/** Every option at `level`, under the route's upper choices: the full catalogue, each with its availability. */
export function routeOptions(route: AgentRoute, ctx: RouteContext, level: RouteLevel): RouteOption[] {
  const opt = (id: string, name: string, candidate: AgentRoute, price?: RoutePrice): RouteOption => {
    const a = routeAvailability(candidate, ctx, level)
    return a.ok ? { id, label: name, ok: true, price } : { id, label: name, ok: false, reason: a.reason, price }
  }
  switch (level) {
    case 'harness':
      return Object.entries(ctx.harnesses).map(([id, h]) => opt(id, h.label, { ...route, harness: id }))
    case 'provider':
      return Object.entries(ctx.providers).map(([id, p]) => opt(id, label(p, id), { ...route, provider: id }, p.price))
    case 'model':
      return (ctx.providers[route.provider]?.models ?? []).map((m) =>
        opt(m.id, label(m, m.id), { ...route, model: m.id })
      )
    case 'version': {
      const provider = ctx.providers[route.provider]
      return (modelOf(route, ctx)?.versions ?? []).map((v) =>
        opt(v.id, label(v, v.id), { ...route, version: v.id }, v.price ?? provider?.price)
      )
    }
  }
}

/**
 * The route after a choice at `changed`: each lower choice that is no longer
 * available (or no longer listed) moves to the first available option at its
 * level. With none available it moves to the first one only a missing login
 * or API key stops (so the reason shown is the one the user can fix), else it
 * keeps the current choice, else the first listed one, else ''.
 */
export function repairRoute(route: AgentRoute, ctx: RouteContext, changed: RouteLevel): AgentRoute {
  const out = { ...route }
  const everyCredential: RouteContext = { ...ctx, logins: ALL_PRESENT, secrets: ALL_PRESENT }
  for (const level of ROUTE_LEVELS.slice(ROUTE_LEVELS.indexOf(changed) + 1)) {
    const options = routeOptions(out, ctx, level)
    const current = options.find((o) => o.id === out[level])
    if (current?.ok) continue
    const credentialOnly = () =>
      options.find((o) => routeAvailability({ ...out, [level]: o.id }, everyCredential, level).ok)
    out[level] = (options.find((o) => o.ok) ?? credentialOnly() ?? current ?? options[0])?.id ?? ''
  }
  return out
}

/** A login or secret map in which every name is present. */
const ALL_PRESENT: Record<string, boolean> = new Proxy({}, { get: () => true })

/** The provider and model in `catalogue` that list `version`, preferring `provider` when given. */
export function findVersion(
  catalogue: RouteCatalogue,
  version: string,
  provider?: string
): { provider: string; model: string } | undefined {
  const ids = provider && catalogue[provider] ? [provider, ...Object.keys(catalogue)] : Object.keys(catalogue)
  for (const id of ids) {
    for (const m of catalogue[id]!.models) {
      if (m.versions.some((v) => v.id === version)) return { provider: id, model: m.id }
    }
  }
  return undefined
}

/** A short price label: `$4 / $20 per M`, `$20 / month`, a note, or ''. */
export function formatRoutePrice(price: RoutePrice | undefined): string {
  if (!price) return ''
  if (price.inPerM !== undefined || price.outPerM !== undefined) {
    if (price.inPerM === 0 && price.outPerM === 0) return 'free'
    return `$${price.inPerM ?? '?'} / $${price.outPerM ?? '?'} per M`
  }
  if (price.monthly !== undefined) return `$${price.monthly} / month`
  return price.note ?? ''
}

/** A model with one version of the same id. */
function one(id: string, label: string, versionLabel: string, price?: RoutePrice): RouteModel {
  return { id, label, versions: [{ id, label: versionLabel, ...(price ? { price } : {}) }] }
}

/**
 * The catalogue a fresh install starts with (`agentBackend.providers`). Local
 * providers are not listed here: the server derives them from the config's own
 * endpoints. Prices are US dollars; Cognition's are what `devin models` lists
 * (checked 2026-11-18). The cloud providers with no credential yet are listed so
 * they can be chosen once a key is set; their model ids and prices come from
 * public price lists of November 2026 (Google and xAI: January 2027) and are
 * worth checking before use.
 */
export const DEFAULT_ROUTE_PROVIDERS: RouteCatalogue = {
  anthropic: {
    label: 'Anthropic',
    protocol: 'anthropic',
    credential: { kind: 'login', login: 'claude' },
    price: { note: 'subscription' },
    models: [
      { id: 'opus', label: 'Opus', versions: [{ id: 'claude-opus-5-5', label: '5.5' }] },
      {
        id: 'sonnet',
        label: 'Sonnet',
        versions: [
          { id: 'claude-sonnet-5-5', label: '5.5' },
          { id: 'claude-sonnet-5', label: '5' }
        ]
      },
      { id: 'fable', label: 'Fable', versions: [{ id: 'claude-fable-5-1', label: '5.1' }] },
      { id: 'haiku', label: 'Haiku', versions: [{ id: 'claude-haiku-4-5-20251001', label: '4.5' }] }
    ]
  },
  cognition: {
    label: 'Cognition',
    protocol: 'vendor',
    credential: { kind: 'login', login: 'devin' },
    price: { note: 'subscription' },
    models: [
      {
        id: 'swe-2',
        label: 'SWE-2',
        versions: [
          { id: 'swe-2-high', label: 'High', price: { note: 'free' } },
          { id: 'swe-2-medium', label: 'Medium', price: { note: 'free' } },
          { id: 'swe-2-max', label: 'Max', price: { note: 'free' } },
          { id: 'swe-2-high-lightning', label: 'High Lightning', price: { inPerM: 1, outPerM: 5 } }
        ]
      },
      {
        id: 'swe-2-flash',
        label: 'SWE-2 Flash',
        versions: [
          { id: 'swe-2-flash-high', label: 'High', price: { note: 'free' } },
          { id: 'swe-2-flash-medium', label: 'Medium', price: { note: 'free' } },
          { id: 'swe-2-flash-max', label: 'Max', price: { note: 'free' } }
        ]
      },
      {
        id: 'claude-opus-5.5',
        label: 'Claude Opus 5.5',
        versions: [
          { id: 'claude-opus-5-5-high', label: 'High', price: { inPerM: 4, outPerM: 20 } },
          { id: 'claude-opus-5-5-medium', label: 'Medium', price: { inPerM: 4, outPerM: 20 } }
        ]
      },
      {
        id: 'adaptive',
        label: 'Adaptive',
        versions: [{ id: 'adaptive', label: 'Adaptive', price: { inPerM: 0.5, outPerM: 2 } }]
      }
    ]
  },
  openai: {
    label: 'OpenAI',
    protocol: 'openai',
    protocols: ['openai-responses'],
    credential: { kind: 'apiKey', secret: 'openai-api-key' },
    endpoint: 'openai',
    models: [
      {
        id: 'gpt-6',
        label: 'GPT-6',
        versions: [{ id: 'gpt-6-astra', label: 'Astra', price: { inPerM: 10, outPerM: 50 } }]
      },
      {
        id: 'gpt-6.1',
        label: 'GPT-6.1',
        versions: [
          { id: 'gpt-6.1-sol', label: 'Sol', price: { inPerM: 2, outPerM: 10 } },
          { id: 'gpt-6.1-terra', label: 'Terra', price: { inPerM: 1, outPerM: 5 } }
        ]
      }
    ]
  },
  // https://aistudio.google.com/docs/pricing (2027-01-01): standard paid tier, prompts up to 200k tokens;
  // 3.8 Flash at its price from 2027-01-01. The Gemini API's OpenAI-compatible endpoint.
  google: {
    label: 'Google',
    protocol: 'openai',
    vendor: 'google',
    credential: { kind: 'apiKey', secret: 'gemini-api-key' },
    endpoint: 'gemini',
    models: [
      one('gemini-4-neon', 'Gemini 4 Neon', 'Neon', { inPerM: 3, outPerM: 15 }),
      one('gemini-4-carbon', 'Gemini 4 Carbon', 'Carbon', { inPerM: 4, outPerM: 20 }),
      one('gemini-helium', 'Gemini Helium', 'Helium', { inPerM: 1.5, outPerM: 7.5 }),
      one('gemini-3.8-flash', 'Gemini 3.8 Flash', '3.8 Flash', { inPerM: 1.5, outPerM: 7.5 }),
      one('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', '3.5 Flash-Lite', { inPerM: 0.3, outPerM: 2.5 })
    ]
  },
  // Antigravity CLI (`agy`) on its Google sign-in: the models its ACP `model` option offers (1.6.7).
  antigravity: {
    label: 'Antigravity',
    protocol: 'vendor',
    vendor: 'google',
    credential: { kind: 'login', login: 'antigravity' },
    price: { note: 'subscription' },
    models: [
      one('gemini-4-neon', 'Gemini 4 Neon', 'Neon'),
      one('gemini-4-carbon', 'Gemini 4 Carbon', 'Carbon'),
      one('gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'Hydrogen'),
      one('gemini-3.8-flash', 'Gemini 3.8 Flash', '3.8 Flash')
    ]
  },
  // https://docs.grok.com/docs/models and https://docs.grok.com/developers/pricing (2027-01-01).
  xai: {
    label: 'xAI',
    protocol: 'openai',
    vendor: 'xai',
    credential: { kind: 'apiKey', secret: 'xai-api-key' },
    endpoint: 'xai',
    models: [
      one('grok-4.7', 'Grok 4.7', '4.7', { inPerM: 2, outPerM: 6 }),
      one('grok-4.6', 'Grok 4.6', '4.6', { inPerM: 2, outPerM: 6 }),
      one('grok-4.3', 'Grok 4.3', '4.3', { inPerM: 1.25, outPerM: 2.5 }),
      one('grok-4.20-0309-reasoning', 'Grok 4.20 Reasoning', '4.20 0309', { inPerM: 1.25, outPerM: 2.5 }),
      one('grok-4.20-0309-non-reasoning', 'Grok 4.20', '4.20 0309', { inPerM: 1.25, outPerM: 2.5 })
    ]
  },
  // Grok Build (`grok`) on its grok.com sign-in.
  grok: {
    label: 'Grok',
    protocol: 'vendor',
    vendor: 'xai',
    credential: { kind: 'login', login: 'grok' },
    price: { note: 'subscription' },
    models: [one('grok-4.7', 'Grok 4.7', '4.7'), one('grok-4.6', 'Grok 4.6', '4.6'), one('grok-4.5', 'Grok 4.5', '4.5')]
  },
  // https://api-docs.deepseek.com (2026-11-18): chat completions at
  // https://api.deepseek.com; peak prices per M tokens (cache miss), off-peak half.
  deepseek: {
    label: 'DeepSeek',
    protocol: 'openai',
    credential: { kind: 'apiKey', secret: 'deepseek-api-key' },
    endpoint: 'deepseek',
    models: [
      {
        id: 'deepseek-v4-pro',
        label: 'V4 Pro',
        versions: [{ id: 'deepseek-v4-pro', label: 'V4 Pro', price: { inPerM: 1.32, outPerM: 3.96 } }]
      },
      {
        id: 'deepseek-flash',
        label: 'Flash',
        versions: [{ id: 'deepseek-flash', label: 'V4.1 Flash', price: { inPerM: 0.3, outPerM: 1.2 } }]
      }
    ]
  },
  openrouter: {
    label: 'OpenRouter',
    protocol: 'openai',
    credential: { kind: 'apiKey', secret: 'openrouter-api-key' },
    endpoint: 'openrouter',
    models: []
  }
}
