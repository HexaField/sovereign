// Agent routes on the server: the catalogue (config providers plus the local
// endpoints), the context `routeAvailability` reads (logins and secrets present,
// the thread's folder, the harness profiles), the route a thread runs on today
// (mapped from its harness profile and model when it stores none), and the
// profile, model and endpoint that run a route. The pure parts live in
// `@sovereign/core` (agent-route.ts), shared with the client.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  findVersion,
  type AgentRoute,
  type HarnessRouteCapability,
  type RouteCatalogue,
  type RouteContext,
  type RouteHarness,
  type RouteProvider,
  type RouteRole
} from '@sovereign/core'
import type { HarnessProfile, ModelEndpoint, SovereignConfig } from '@sovereign/config'
import type { HarnessAdapter } from './adapter.js'
import { createEndpointModels, type EndpointModels } from './endpoint-models.js'
import { HARNESS_ADAPTERS, PRIVATE_ROOTS, expandHome, findBinary, resolveHarnessCwd } from './spawn.js'

/** The built-in Claude Code harness: Anthropic on the Claude login, the one cloud harness a private folder allows. */
export const CLAUDE_ROUTE: HarnessRouteCapability = {
  label: 'Claude Code',
  protocols: ['anthropic'],
  vendors: [],
  credentials: ['login'],
  logins: ['claude'],
  roles: ['thread', 'subagent'],
  remote: false,
  privateOk: true
}

/** The local LLM backend: the servers in `localLlm.endpoints` only. */
export const LOCAL_LLM_ROUTE: HarnessRouteCapability = {
  label: 'Local LLM',
  protocols: ['openai'],
  vendors: [],
  credentials: ['local'],
  logins: [],
  roles: ['thread', 'subagent'],
  remote: false,
  needsLocalLlmEndpoint: true
}

/** Every harness a route can name, in display order: adapter id → capability. */
export function harnessRouteCapabilities(
  adapters: Record<string, HarnessAdapter> = HARNESS_ADAPTERS
): Record<string, HarnessRouteCapability> {
  return {
    claude: CLAUDE_ROUTE,
    'local-llm': LOCAL_LLM_ROUTE,
    ...Object.fromEntries(Object.entries(adapters).map(([id, a]) => [id, a.route]))
  }
}

/**
 * Where each login keeps its credentials (home-relative), and the env vars that
 * stand in for one. A login is present when any exists; nothing is read. A login
 * kept outside files (the OS keyring) names a `status` command of its CLI that
 * exits 0 when signed in.
 */
export const LOGIN_FILES: Record<
  string,
  { files: string[]; env?: string[]; status?: { bin: string; args: string[] } }
> = {
  claude: { files: ['.claude/.credentials.json'], env: ['CLAUDE_CODE_OAUTH_TOKEN'] },
  devin: { files: ['.local/share/devin/credentials.toml'] },
  codex: { files: ['.codex/auth.json'] },
  grok: { files: ['.grok/auth.json'] },
  antigravity: { files: [], status: { bin: 'agy', args: ['login', '--status'] } }
}

/** How long a status command's answer stands. */
const LOGIN_STATUS_TTL_MS = 60_000
const loginStatusCache = new Map<string, { at: number; ok: boolean }>()

/** Whether the CLI says it is signed in, asked at most once a minute per binary and home. */
function loginStatus(status: { bin: string; args: string[] }, home: string, env: NodeJS.ProcessEnv): boolean {
  const bin = findBinary(status.bin, env.PATH, home)
  if (!bin) return false
  const key = `${bin}\0${home}`
  const hit = loginStatusCache.get(key)
  if (hit && Date.now() - hit.at < LOGIN_STATUS_TTL_MS) return hit.ok
  const r = spawnSync(bin, status.args, {
    // The whole env: a keyring is reached through the session bus (DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR).
    env: { ...env, HOME: home },
    stdio: 'ignore',
    timeout: 5_000
  })
  const ok = r.status === 0
  loginStatusCache.set(key, { at: Date.now(), ok })
  return ok
}

export function loginsPresent(home: string, env: NodeJS.ProcessEnv = process.env): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const [login, where] of Object.entries(LOGIN_FILES)) {
    out[login] =
      (where.env ?? []).some((name) => !!env[name]) ||
      where.files.some((f) => fs.existsSync(path.join(home, f))) ||
      (!!where.status && loginStatus(where.status, home, env))
  }
  return out
}

type LocalLlmConfig = Pick<SovereignConfig['agentBackend']['localLlm'], 'model' | 'endpoints'>

const basename = (id: string) => (id.includes('/') ? id.split('/').pop()! : id)

/** The endpoints no provider names: each becomes a provider of its own. */
function unnamedEndpoints(
  providers: RouteCatalogue,
  endpoints: Record<string, ModelEndpoint>
): Record<string, ModelEndpoint> {
  const named = new Set(Object.values(providers).map((p) => p.endpoint))
  return Object.fromEntries(Object.entries(endpoints).filter(([name]) => !named.has(name) && !providers[name]))
}

/**
 * The full catalogue: the configured providers, then one provider per local LLM
 * server (`local:<id>`, from `localLlm.endpoints`, else the flat `localLlm.model`),
 * then one per `agentBackend.endpoints` entry no provider names (its models are
 * the ones the endpoint lists, and the profiles' models on it).
 */
export function routeCatalogue(cfg: {
  providers?: RouteCatalogue
  localLlm?: LocalLlmConfig
  endpoints?: Record<string, ModelEndpoint>
  profiles?: Record<string, HarnessProfile>
  /** Endpoint name → the model ids it lists (endpoint-models.ts). */
  listed?: Record<string, string[]>
}): RouteCatalogue {
  const out: RouteCatalogue = { ...cfg.providers }
  const local = cfg.localLlm
  const servers =
    local?.endpoints && local.endpoints.length > 0
      ? local.endpoints.map((e) => ({ id: e.id, label: e.label, models: e.models }))
      : local?.model
        ? [{ id: 'default', label: undefined, models: [local.model] }]
        : []
  for (const s of servers) {
    out[`local:${s.id}`] = {
      label: s.label ?? `Local (${s.id})`,
      protocol: 'openai',
      credential: { kind: 'local' },
      localLlmEndpoint: s.id,
      local: true,
      price: { inPerM: 0, outPerM: 0 },
      models: s.models.map((m) => ({ id: m, label: basename(m), versions: [{ id: m, label: 'Default' }] }))
    }
  }
  for (const [name, ep] of Object.entries(unnamedEndpoints(out, cfg.endpoints ?? {}))) {
    const models = [
      ...new Set([
        ...(cfg.listed?.[name] ?? []),
        ...Object.values(cfg.profiles ?? {})
          .filter((p) => p.endpoint === name && p.model)
          .map((p) => p.model!)
      ])
    ]
    const provider: RouteProvider = {
      label: name,
      protocol: ep.api,
      credential: ep.apiKeySecret ? { kind: 'apiKey', secret: ep.apiKeySecret } : { kind: 'local' },
      endpoint: name,
      local: ep.local,
      ...(ep.local ? { price: { inPerM: 0, outPerM: 0 } } : {}),
      models: models.map((m) => ({ id: m, label: basename(m), versions: [{ id: m, label: 'Default' }] }))
    }
    out[name] = provider
  }
  return out
}

function isInside(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/** The configured profile names with this adapter; `claude` and `local` stand in when none is configured. */
function profilesFor(adapter: string, profiles: Record<string, HarnessProfile>): string[] {
  const names = Object.keys(profiles).filter((n) => profiles[n]!.adapter === adapter)
  if (names.length === 0 && adapter === 'claude') return ['claude']
  if (names.length === 0 && adapter === 'local-llm') return ['local']
  return names
}

export interface RouteContextInput {
  role: RouteRole
  home: string
  /** The thread's folder; unset when it has no session yet. */
  cwd?: string
  dataDir: string
  configDir?: string
  catalogue: RouteCatalogue
  profiles: Record<string, HarnessProfile>
  endpoints: Record<string, ModelEndpoint>
  /** Whether a secret of this name is set (never its value). */
  hasSecret: (name: string) => boolean
  logins: Record<string, boolean>
  /** Backends on (`agentBackend.enabled`): the local LLM harness needs `local-llm`. */
  enabledBackends: string[]
  adapters?: Record<string, HarnessAdapter>
  pathEnv?: string
  /** A thread's folder candidates, best first. Given (thread role), a harness that runs threads
   *  is checked against the folder it would get from these or its allowed roots, not `cwd`. */
  threadFolders?: string[]
}

export interface HarnessFolderInput {
  home: string
  dataDir: string
  configDir?: string
  /** The profile name. */
  name: string
  profile: HarnessProfile
  adapter: HarnessAdapter
  /** The endpoint the thread would talk to; a local one may see a private folder its roots allow. */
  endpoint?: ModelEndpoint
}

/** The real path of `folder` when a thread of this harness may work there. */
function harnessFolder(i: HarnessFolderInput, folder: string): string | undefined {
  try {
    return resolveHarnessCwd(folder, {
      home: i.home,
      name: i.name,
      allowedRoots: i.profile.allowedRoots ?? [],
      deniedRoots: [i.dataDir, ...(i.configDir ? [i.configDir] : [])],
      privateOk: !!i.endpoint?.local && !i.adapter.remote
    })
  } catch {
    return undefined
  }
}

/** The first candidate, else the first allowed root, a thread of this harness may work in. */
function pickFolder(i: HarnessFolderInput, candidates: Array<string | undefined>): string | undefined {
  for (const c of [...candidates, ...(i.profile.allowedRoots ?? [])]) {
    const real = c ? harnessFolder(i, c) : undefined
    if (real) return real
  }
  return undefined
}

const rootsText = (profile: HarnessProfile): string => profile.allowedRoots?.join(', ') || 'its allowed roots'

/** `~/…` for a path under the home directory. */
function homeRelative(p: string, home: string): string {
  const real = realOrResolved(home)
  return isInside(p, real) ? '~' + p.slice(real.length) : p
}

/** The most folders the picker lists. */
const MAX_FOLDERS = 500

/** The folders a thread of this harness may be given: its allowed roots and two levels below. */
function listFolders(i: HarnessFolderInput): string[] {
  const found = new Set<string>()
  const visit = (folder: string, depth: number) => {
    const real = found.size < MAX_FOLDERS ? harnessFolder(i, folder) : undefined
    if (!real) return
    found.add(real)
    if (depth === 0) return
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(real, { withFileTypes: true })
    } catch {
      return
    }
    // Symlinks are left out: one can lead anywhere, and the folder it names is listed itself if allowed.
    for (const e of entries)
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
        visit(path.join(real, e.name), depth - 1)
  }
  for (const root of i.profile.allowedRoots ?? []) visit(root, 2)
  return [...found].map((f) => homeRelative(f, i.home)).sort()
}

/** The context `routeAvailability` checks a route against, for one role in the thread's folder. */
export function buildRouteContext(input: RouteContextInput): RouteContext {
  const adapters = input.adapters ?? HARNESS_ADAPTERS
  const cwdReal = input.cwd ? realOrResolved(expandHome(input.cwd, input.home)) : undefined
  const privateRoots = [...PRIVATE_ROOTS, input.dataDir, ...(input.configDir ? [input.configDir] : [])].map((r) =>
    realOrResolved(expandHome(r, input.home))
  )
  const isPrivate = (dir: string) => privateRoots.some((root) => isInside(dir, root))
  const privateCwd = !!cwdReal && isPrivate(cwdReal)

  const harnesses: Record<string, RouteHarness> = {}
  for (const [id, cap] of Object.entries(harnessRouteCapabilities(adapters))) {
    const names = profilesFor(id === 'local-llm' ? 'local-llm' : id, input.profiles)
    const profile = names[0] ? input.profiles[names[0]] : undefined
    const adapter = adapters[id]
    let installed = true
    let cwdRefusal: string | undefined
    // Set when the harness gets a folder of its own, so the thread's does not decide.
    let ownPrivate: boolean | undefined
    if (adapter) {
      installed = profile?.bin
        ? fs.existsSync(expandHome(profile.bin, input.home))
        : !!findBinary(adapter.bin, input.pathEnv ?? process.env.PATH, input.home)
      if (profile && input.role === 'thread' && input.threadFolders && adapter.threadCapable) {
        const folder = pickFolder(
          {
            home: input.home,
            dataDir: input.dataDir,
            configDir: input.configDir,
            name: names[0]!,
            profile,
            adapter,
            endpoint: profile.endpoint ? input.endpoints[profile.endpoint] : undefined
          },
          input.threadFolders
        )
        ownPrivate = folder ? isPrivate(folder) : false
        if (!folder) cwdRefusal = `${cap.label} has no folder to work in. Add one under ${rootsText(profile)}`
      } else if (profile && input.cwd) {
        try {
          // allowedRoots only: the private-folder rule is the route check's own.
          resolveHarnessCwd(input.cwd, {
            home: input.home,
            name: names[0]!,
            allowedRoots: profile.allowedRoots ?? [],
            privateOk: true
          })
        } catch (err) {
          cwdRefusal = (err instanceof Error ? err.message : String(err)).replace(/^agents_spawn: /, '')
        }
      }
    }
    harnesses[id] = {
      ...cap,
      ...(profile?.model && cap.versions ? { versions: [...cap.versions, profile.model] } : {}),
      configured: names.length > 0,
      installed,
      enabled: id !== 'local-llm' || input.enabledBackends.includes('local-llm'),
      ...(cwdRefusal ? { cwdRefusal } : {}),
      ...(ownPrivate !== undefined ? { privateCwd: ownPrivate } : {})
    }
  }

  const secrets: Record<string, boolean> = {}
  for (const p of Object.values(input.catalogue)) {
    if (p.credential.kind === 'apiKey') secrets[p.credential.secret] = input.hasSecret(p.credential.secret)
  }
  const endpoints: RouteContext['endpoints'] = {}
  for (const [name, ep] of Object.entries(input.endpoints)) endpoints[name] = { api: ep.api, local: ep.local }

  return {
    role: input.role,
    harnesses,
    providers: input.catalogue,
    logins: input.logins,
    secrets,
    endpoints,
    privateCwd
  }
}

/** What runs a route: a harness profile, the model id it passes on, and the endpoint a runner adapter talks to. */
export interface RouteRun {
  profile: string
  adapter: string
  model: string
  endpoint?: string
}

/**
 * The profile that runs `route`: one with the route's adapter, preferring the
 * one already on the provider's endpoint (else one with no endpoint, else the
 * first). Undefined when no profile has that adapter.
 */
export function routeRun(
  route: AgentRoute,
  profiles: Record<string, HarnessProfile>,
  catalogue: RouteCatalogue
): RouteRun | undefined {
  const names = profilesFor(route.harness, profiles)
  if (names.length === 0) return undefined
  const provider = catalogue[route.provider]
  const endpoint = provider?.endpoint
  const name =
    (endpoint && names.find((n) => profiles[n]?.endpoint === endpoint)) ??
    names.find((n) => !profiles[n]?.endpoint) ??
    names[0]!
  const cap = harnessRouteCapabilities()[route.harness]
  // A vendor's own CLI (Grok Build, Antigravity) on the vendor's API provider takes the endpoint for its key;
  // on its login it needs none.
  const ownApi = !!provider?.vendor && provider.credential.kind === 'apiKey' && !!cap?.vendors.includes(provider.vendor)
  return {
    profile: name,
    adapter: route.harness,
    model: route.version,
    ...((cap?.needsEndpoint || ownApi) && endpoint ? { endpoint } : {})
  }
}

/** The provider a harness reaches by default, for mapping a legacy setting onto a route. */
function defaultProvider(
  adapter: string,
  profile: HarnessProfile | undefined,
  catalogue: RouteCatalogue
): string | undefined {
  if (adapter === 'claude') return 'anthropic'
  if (adapter === 'devin') return 'cognition'
  const ids = Object.keys(catalogue)
  if (adapter === 'local-llm') return ids.find((id) => catalogue[id]!.localLlmEndpoint)
  if (profile?.endpoint) return ids.find((id) => catalogue[id]!.endpoint === profile.endpoint)
  // Grok Build and Antigravity with no endpoint run on their own login.
  if (adapter === 'grok' || adapter === 'antigravity') return adapter
  return undefined
}

/**
 * The route a thread runs on when it stores none: its harness profile's adapter,
 * and the model it runs (the thread's, else the profile's, else the harness
 * default) looked up in the catalogue. A model the catalogue does not list keeps
 * its id as model and version, so the picker shows it (and why it cannot be chosen).
 */
export function routeFromProfile(opts: {
  profileName: string
  profiles: Record<string, HarnessProfile>
  catalogue: RouteCatalogue
  model?: string
  /** The harness's own default model (Claude Code's `defaultModel`, the local LLM's `model`). */
  defaultModel?: (adapter: string) => string | undefined
}): AgentRoute {
  const profile = opts.profiles[opts.profileName]
  const adapter = profile?.adapter ?? (opts.profileName === 'local' ? 'local-llm' : 'claude')
  const bare = opts.model?.replace(/^anthropic\//, '')
  const version = bare || profile?.model || opts.defaultModel?.(adapter) || ''
  const preferred = defaultProvider(adapter, profile, opts.catalogue)
  const found = version ? findVersion(opts.catalogue, version, preferred) : undefined
  const provider =
    found && (!preferred || found.provider === preferred || !opts.catalogue[preferred]) ? found : undefined
  if (provider) return { harness: adapter, provider: provider.provider, model: provider.model, version }
  if (preferred && version) {
    const model = opts.catalogue[preferred]?.models.find((m) => m.versions.some((v) => v.id === version))
    if (model) return { harness: adapter, provider: preferred, model: model.id, version }
  }
  return { harness: adapter, provider: preferred ?? '', model: version, version }
}

/** The live config slice agent routes read. */
export interface AgentRoutesConfig {
  providers?: RouteCatalogue
  harnesses?: Record<string, HarnessProfile>
  endpoints?: Record<string, ModelEndpoint>
  enabled?: string[]
  defaultHarness?: string
  claudeCode?: { defaultModel?: string }
  localLlm?: LocalLlmConfig
  subagentDefaults?: { harness?: string; backend?: string; model?: string }
}

export interface AgentRoutesDeps {
  /** `agentBackend`, read on every call. */
  config: () => AgentRoutesConfig
  home: string
  dataDir: string
  configDir?: string
  hasSecret: (name: string) => boolean
  env?: NodeJS.ProcessEnv
  adapters?: Record<string, HarnessAdapter>
  /** The folders of a membrane's workspaces, in its order. */
  membraneFolders?: (membraneId: string) => string[]
  /** A secret's value, to list the models of an endpoint that needs a key. */
  secret?: (name: string) => string | undefined
  fetch?: typeof fetch
  /** The endpoint model lists, when the caller also needs to invalidate them. */
  endpointModels?: EndpointModels
  /** Whatever else `refresh` waits for (the models the local servers run). */
  beforeRefresh?: () => Promise<void>
}

/** The thread fields agent routes read. */
export interface RouteThread {
  harness?: string
  /** The folder saved for a CLI-harness thread. */
  cwd?: string
  membraneId?: string
  model?: string
  route?: AgentRoute
  subagentHarness?: string
  subagentBackend?: string
  subagentModel?: string
  subagentRoute?: AgentRoute
}

export interface AgentRoutes {
  catalogue(): RouteCatalogue
  /** Ask the endpoints for their models (cached); `catalogue` and `context` then have them. */
  refresh(): Promise<void>
  /** For the thread role, a harness that gets a folder of its own is checked against that one, not `cwd`. */
  context(role: RouteRole, cwd: string | undefined, thread?: RouteThread): RouteContext
  current(thread: RouteThread, role: RouteRole): { route: AgentRoute; inherited?: boolean }
  run(route: AgentRoute): RouteRun | undefined
  /**
   * The folder a thread works in on this run: `chosen` (that one or an error), else the first allowed of
   * the thread's saved folder, `sessionCwd`, its membrane's workspaces and the profile's allowed roots.
   * Undefined for a harness that runs in the session's folder (Claude Code, the local LLM).
   */
  folder(
    thread: RouteThread,
    run: { profile: string; endpoint?: string },
    opts?: { sessionCwd?: string; chosen?: string }
  ): { cwd: string } | { error: string } | undefined
  /** The folders to choose from for this run, `~/…` under the home directory. */
  folderChoices(run: { profile: string; endpoint?: string }): string[]
  /** A folder as the choices write it. */
  displayFolder(cwd: string): string
}

const LEGACY_KIND_ADAPTER: Record<string, string> = { 'claude-code': 'claude', 'local-llm': 'local-llm' }

/**
 * Agent routes over live config: the catalogue, the availability context per
 * role and folder, the route a thread runs on (stored, else mapped from its
 * harness and model), and the profile that runs a route.
 */
export function createAgentRoutes(deps: AgentRoutesDeps): AgentRoutes {
  const cfg = () => deps.config()
  const models = deps.endpointModels ?? createEndpointModels({ secret: deps.secret, fetch: deps.fetch })
  const profiles = () => cfg().harnesses ?? {}
  const catalogue = () =>
    routeCatalogue({
      providers: cfg().providers,
      localLlm: cfg().localLlm,
      endpoints: cfg().endpoints,
      profiles: profiles(),
      listed: models.known()
    })
  const membraneFolders = (thread: RouteThread) =>
    thread.membraneId ? (deps.membraneFolders?.(thread.membraneId) ?? []) : []
  /** What a harness folder check needs for this run; undefined when the harness takes no folder. */
  const folderInput = (run: { profile: string; endpoint?: string }): HarnessFolderInput | undefined => {
    const profile = profiles()[run.profile]
    const adapter = profile ? (deps.adapters ?? HARNESS_ADAPTERS)[profile.adapter] : undefined
    if (!profile || !adapter?.threadCapable) return undefined
    const endpoint = run.endpoint ?? profile.endpoint
    return {
      home: deps.home,
      dataDir: deps.dataDir,
      configDir: deps.configDir,
      name: run.profile,
      profile,
      adapter,
      endpoint: endpoint ? cfg().endpoints?.[endpoint] : undefined
    }
  }
  const defaultModel = (adapter: string): string | undefined => {
    const c = cfg()
    if (adapter === 'claude') return c.claudeCode?.defaultModel
    if (adapter === 'local-llm') {
      const eps = c.localLlm?.endpoints ?? []
      return c.localLlm?.model || eps[0]?.defaultModel || eps[0]?.models[0]
    }
    return undefined
  }
  const profileForKind = (kind: string | undefined): string | undefined => {
    const adapter = kind ? LEGACY_KIND_ADAPTER[kind] : undefined
    if (!adapter) return undefined
    return profilesFor(adapter, profiles())[0] ?? (adapter === 'local-llm' ? 'local' : undefined)
  }
  const mapped = (profileName: string, model: string | undefined): AgentRoute =>
    routeFromProfile({ profileName, profiles: profiles(), catalogue: catalogue(), model, defaultModel })

  return {
    catalogue,
    async refresh() {
      const providers = routeCatalogue({ providers: cfg().providers })
      await Promise.all([deps.beforeRefresh?.(), models.refresh(unnamedEndpoints(providers, cfg().endpoints ?? {}))])
    },
    context(role, cwd, thread) {
      const c = cfg()
      return buildRouteContext({
        role,
        home: deps.home,
        ...(cwd ? { cwd } : {}),
        ...(role === 'thread'
          ? {
              threadFolders: [thread?.cwd, cwd, ...(thread ? membraneFolders(thread) : [])].filter(
                (f): f is string => !!f
              )
            }
          : {}),
        dataDir: deps.dataDir,
        ...(deps.configDir ? { configDir: deps.configDir } : {}),
        catalogue: catalogue(),
        profiles: profiles(),
        endpoints: c.endpoints ?? {},
        hasSecret: deps.hasSecret,
        logins: loginsPresent(deps.home, deps.env ?? process.env),
        enabledBackends: c.enabled ?? [],
        ...(deps.adapters ? { adapters: deps.adapters } : {}),
        ...((deps.env ?? process.env).PATH !== undefined ? { pathEnv: (deps.env ?? process.env).PATH } : {})
      })
    },
    current(thread, role) {
      if (role === 'thread') {
        if (thread.route) return { route: thread.route }
        return { route: mapped(thread.harness ?? cfg().defaultHarness ?? 'claude', thread.model) }
      }
      if (thread.subagentRoute) return { route: thread.subagentRoute }
      const sd = cfg().subagentDefaults ?? {}
      const own = thread.subagentHarness ?? profileForKind(thread.subagentBackend)
      const name = own ?? sd.harness ?? profileForKind(sd.backend) ?? 'claude'
      const adapter = profiles()[name]?.adapter ?? (name === 'claude' ? 'claude' : undefined)
      // agents_spawn's model order: the thread's, then the global one for Claude subagents.
      const model = thread.subagentModel ?? (adapter === 'claude' ? sd.model : undefined)
      return { route: mapped(name, model), ...(own ? {} : { inherited: true }) }
    },
    run(route) {
      return routeRun(route, profiles(), catalogue())
    },
    folder(thread, run, opts) {
      const input = folderInput(run)
      if (!input) return undefined
      const label = input.adapter.route.label
      const roots = rootsText(input.profile)
      if (opts?.chosen) {
        const real = harnessFolder(input, opts.chosen)
        if (real) return { cwd: real }
        return { error: `${label} cannot work in ${opts.chosen}. Choose a folder under ${roots}` }
      }
      const cwd = pickFolder(input, [thread.cwd, opts?.sessionCwd, ...membraneFolders(thread)])
      return cwd ? { cwd } : { error: `${label} has no folder to work in. Add one under ${roots}` }
    },
    folderChoices(run) {
      const input = folderInput(run)
      return input ? listFolders(input) : []
    },
    displayFolder: (cwd) => homeRelative(realOrResolved(expandHome(cwd, deps.home)), deps.home)
  }
}

/** A stored route as an `AgentRoute`, or undefined when it is not one. */
export function parseAgentRoute(raw: unknown): AgentRoute | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const fields = ['harness', 'provider', 'model', 'version'] as const
  if (!fields.every((f) => typeof r[f] === 'string' && r[f])) return undefined
  return {
    harness: r.harness as string,
    provider: r.provider as string,
    model: r.model as string,
    version: r.version as string
  }
}
