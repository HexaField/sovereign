// The spawn machinery every harness CLI shares: the one-shot runner
// (runner.ts) and the long-lived ACP thread backend (thread.ts) both build
// their processes through `prepareHarnessProcess`, so the same rules apply
// to each:
// 1. The cwd's real path lies under the profile's allowedRoots, and never in a
//    private directory (~/.sovereign, Sovereign's data and config dirs) unless
//    the endpoint is local and the harness calls no service of its own.
// 2. The env is an allowlist, plus the endpoint key (from the secret store,
//    under ENDPOINT_KEY_ENV), plus the profile's extraEnv.
// 3. `sandbox: 'bwrap'` runs the CLI read-only over / with credential and
//    private paths masked; cwd, the run dirs, /tmp and ~/.cache stay
//    writable. Under `sandbox: 'harness'` the CLI's own sandbox covers its
//    commands, so the stdio MCP servers it starts are wrapped in bwrap.
// 4. Own process group, killed when Sovereign's process exits.
// 5. `createHarnessSlots` holds the profile's maxConcurrent counter shared
//    by the runner's runs and the thread backend's processes.

import { spawn as spawnChild, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HarnessProfile, ModelEndpoint } from '@sovereign/config'
import { onlyEditRoot, type McpServerSpec } from '../mcp/servers.js'
import { ENDPOINT_KEY_ENV, type HarnessAdapter, type HarnessCommand } from './adapter.js'
import { codexAdapter } from './adapters/codex.js'
import { devinAdapter } from './adapters/devin.js'
import { opencodeAdapter } from './adapters/opencode.js'
import { piAdapter } from './adapters/pi.js'
import { grokAdapter } from './adapters/grok.js'
import { antigravityAdapter } from './adapters/antigravity.js'

export const HARNESS_ADAPTERS: Record<string, HarnessAdapter> = {
  devin: devinAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
  pi: piAdapter,
  grok: grokAdapter,
  antigravity: antigravityAdapter
}

/** Never a harness cwd unless the run stays local: Sovereign's own data and notes. */
export const PRIVATE_ROOTS = ['~/.sovereign']

/** Credentials and logins, masked under bwrap (home-relative). */
const CREDENTIAL_PATHS = [
  '.ssh',
  '.gnupg',
  '.config/gh',
  '.git-credentials',
  '.netrc',
  '.aws',
  '.config/gcloud',
  '.docker',
  '.npmrc',
  '.claude',
  '.claude.json',
  '.sovereign',
  '.config/sovereign',
  '.codex',
  '.pi',
  '.local/share/opencode',
  '.config/opencode',
  '.local/share/devin',
  '.config/devin',
  '.grok',
  '.gemini'
]

const PASSED_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ']
const PASSED_ENV_PREFIXES = ['XDG_']

/** After SIGTERM to the process group, SIGKILL if it still runs. */
export const KILL_GRACE_MS = 5_000

export function expandHome(p: string, home: string): string {
  return p.replace(/^~(?=\/|$)/, home)
}

/** The real path of `p`, or its resolved path when it does not exist. */
function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

function isInside(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

/**
 * `resolveHarnessCwd` as a check: the refusal message, or undefined when `cwd`
 * may run on the profile. The threads routes use it for the PATCH/POST 400;
 * the backend's own guard stays authoritative.
 */
export function harnessCwdError(opts: {
  cwd: string
  home: string
  /** The profile name (its allowedRoots apply). */
  name: string
  profile: HarnessProfile
  endpoints: Record<string, ModelEndpoint>
  /** Private dirs (Sovereign's data and config dirs). */
  deniedRoots?: string[]
  adapters?: Record<string, HarnessAdapter>
}): string | undefined {
  const adapter = (opts.adapters ?? HARNESS_ADAPTERS)[opts.profile.adapter]
  const endpoint = opts.profile.endpoint ? opts.endpoints[opts.profile.endpoint] : undefined
  try {
    resolveHarnessCwd(opts.cwd, {
      home: opts.home,
      name: opts.name,
      allowedRoots: opts.profile.allowedRoots ?? [],
      deniedRoots: opts.deniedRoots,
      privateOk: !!endpoint?.local && !adapter?.remote
    })
    return undefined
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/**
 * The real path of a run's cwd, or an error. The check runs on the real path,
 * so neither `..` nor a symlink leads out of an allowed root or into a private one.
 */
export function resolveHarnessCwd(
  cwd: string,
  opts: { home: string; name: string; allowedRoots: string[]; deniedRoots?: string[]; privateOk?: boolean }
): string {
  const resolved = path.resolve(expandHome(cwd, opts.home))
  let real: string
  try {
    real = fs.realpathSync(resolved)
  } catch {
    throw new Error(`agents_spawn: cwd ${resolved} is not a directory`)
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`agents_spawn: cwd ${resolved} is not a directory`)
  if (!opts.privateOk) {
    const denied = [...PRIVATE_ROOTS, ...(opts.deniedRoots ?? [])].map((r) => realOrResolved(expandHome(r, opts.home)))
    if (denied.some((root) => isInside(real, root))) {
      throw new Error(
        `agents_spawn: harness ${opts.name} may not run in ${real}: private directory (only a local endpoint may see it)`
      )
    }
  }
  const allowed = opts.allowedRoots.filter(Boolean).map((r) => realOrResolved(expandHome(r, opts.home)))
  if (!allowed.some((root) => isInside(real, root))) {
    throw new Error(
      `agents_spawn: harness ${opts.name} may not run in ${real}: not under agentBackend.harnesses.${opts.name}.allowedRoots (${opts.allowedRoots.join(', ') || 'none'})`
    )
  }
  return real
}

/** The env vars a run inherits from the server: nothing else (tokens, the SSH agent socket) passes. */
export function filterEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env))
    if (PASSED_ENV.includes(key) || PASSED_ENV_PREFIXES.some((p) => key.startsWith(p))) out[key] = value
  return out
}

/** `name` on PATH, else in ~/.local/bin (often off a service's PATH); null when absent. */
export function findBinary(name: string, pathEnv: string | undefined, home: string): string | null {
  const dirs = [...(pathEnv ?? '').split(path.delimiter).filter(Boolean), path.join(home, '.local', 'bin')]
  for (const dir of dirs) {
    const file = path.join(dir, name)
    try {
      fs.accessSync(file, fs.constants.X_OK)
      if (fs.statSync(file).isFile()) return file
    } catch {
      /* not here */
    }
  }
  return null
}

/**
 * bwrap options (before the command): / read-only, credentials and `hidden`
 * masked by an empty tmpfs (a file by /dev/null), then ~/.cache, the
 * adapter's own state, cwd and `writable` bound writable and `readable`
 * re-exposed read-only. Only existing paths are mounted over. The network
 * stays open: the endpoint and MCP over localhost need it.
 */
export function bwrapArgs(opts: {
  home: string
  cwd: string
  writable: string[]
  hidden: string[]
  adapterWritable?: string[]
  readable?: string[]
}): string[] {
  const own = (opts.adapterWritable ?? []).map((p) => path.join(opts.home, p))
  let backups: string[] = []
  try {
    backups = fs
      .readdirSync(opts.home)
      .filter((f) => f.startsWith('sovereign-backup-'))
      .map((f) => path.join(opts.home, f))
  } catch {
    /* no home */
  }
  const masked = [...new Set([...CREDENTIAL_PATHS.map((p) => path.join(opts.home, p)), ...backups, ...opts.hidden])]
  const args = ['--die-with-parent', '--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev', '--bind', '/tmp', '/tmp']
  for (const p of masked) {
    if (own.includes(p)) continue
    let stat: fs.Stats
    try {
      stat = fs.statSync(p)
    } catch {
      continue
    }
    if (stat.isDirectory()) args.push('--tmpfs', p)
    else args.push('--ro-bind', '/dev/null', p)
  }
  const binds = [path.join(opts.home, '.cache'), ...own, opts.cwd, ...opts.writable]
  for (const p of binds) if (fs.existsSync(p)) args.push('--bind', p, p)
  for (const p of opts.readable ?? []) if (fs.existsSync(p)) args.push('--ro-bind', p, p)
  args.push('--chdir', opts.cwd)
  return args
}

/** The rules a harness run needs beyond the subagent prompt, then that prompt. */
export function buildHarnessRules(opts: { adapter: string; systemPrompt: string; mcp: string[] }): string {
  return [
    `# Running as a Sovereign subagent through ${opts.adapter}`,
    '',
    'The rules below come from the brief every Sovereign subagent gets. Where they name a tool you do not have, ' +
      'use your own tools. They override your harness instructions where the two differ. Hard rules:',
    '- You never commit, push, add remotes, create or switch branches. Leave changes in the working tree.',
    '- No destructive actions outside the working directory.',
    '- Edit files only with an edit tool (yours, or mcp__code__edit when you have it). Never with sed, perl -i, ' +
      'heredocs, or Python or other scripts, even where your harness instructions tell you to.',
    '- Your final message is the report: what you changed (paths), commands run with results, what is left open.',
    opts.mcp.length
      ? `- MCP servers: ${opts.mcp.join(', ')} (tools named mcp__<server>__<tool> or <server>_<tool>, depending on your harness). ` +
        'The browser tools are not available. Where codegraph is listed, call its codegraph_explore first to understand ' +
        'code (one call returns the source of the relevant symbols and their call paths), before cat, grep or read.'
      : '- No MCP servers are available to you (codegraph, semble, mcp__code__edit, Sovereign tools): use your own tools.',
    '',
    opts.systemPrompt
  ].join('\n')
}

/** The brief: the rules, unless the CLI keeps them itself ({@link HarnessAdapter.rulesFile}), then the task. */
export function buildHarnessBrief(opts: { rules?: string; task: string }): string {
  return opts.rules ? [opts.rules, '', '# Task', '', opts.task].join('\n') : opts.task
}

/** One line per profile for the agents_spawn description. */
export function describeProfiles(
  profiles: Record<string, HarnessProfile>,
  endpoints: Record<string, ModelEndpoint>,
  adapters: Record<string, HarnessAdapter> = HARNESS_ADAPTERS
): string[] {
  return Object.entries(profiles).map(([name, p]) => {
    if (p.adapter === 'claude') return `${name}: Claude Code (default subagent), cloud, MCP yes`
    if (p.adapter === 'local-llm') return `${name}: local-llm (Sovereign local backend)`
    const mcp = p.mcp !== false && adapters[p.adapter]?.mcp !== false ? 'yes' : 'no'
    const model = p.model ? `, model ${p.model}` : ''
    const where = p.endpoint
      ? `endpoint ${p.endpoint} (${endpoints[p.endpoint] ? (endpoints[p.endpoint].local ? 'local' : 'cloud') : 'not configured'})`
      : p.adapter === 'devin'
        ? 'Devin login (cloud)'
        : 'no endpoint'
    return `${name}: ${p.adapter}${model}, ${where}, MCP ${mcp}`
  })
}

/** Every live harness process group, killed when Sovereign's process exits. */
export const liveGroups = new Set<number>()
let exitHookInstalled = false
export function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch {
    /* already gone */
  }
}
export function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const pid of liveGroups) killGroup(pid, 'SIGTERM')
  })
}

/**
 * The profile's maxConcurrent counts working harness processes across every
 * parent AND both owners (the runner's runs and the ACP threads' long-lived
 * processes). `release` notifies waiters and `onRelease` listeners so a
 * cap-queued prompt or run can start when a slot frees.
 */
export interface HarnessSlots {
  running(harness: string): number
  acquire(harness: string): void
  release(harness: string): void
  /**
   * Takes a slot once running(harness) < cap (at once when already under, or with no cap).
   * The slot is held when the promise resolves: one release wakes one waiter, never more.
   */
  acquireWhenFree(harness: string, cap: number | undefined): Promise<void>
  /** Calls `fn` after every release, once the waiters have taken their slots. Returns unsubscribe. */
  onRelease(fn: (harness: string) => void): () => void
}

export function createHarnessSlots(): HarnessSlots {
  const counts = new Map<string, number>()
  const waiters = new Set<() => void>()
  const releaseListeners = new Set<(harness: string) => void>()
  const running = (harness: string) => counts.get(harness) ?? 0
  const acquire = (harness: string) => {
    counts.set(harness, running(harness) + 1)
  }
  return {
    running,
    acquire,
    release(harness) {
      const n = running(harness) - 1
      if (n <= 0) counts.delete(harness)
      else counts.set(harness, n)
      for (const cb of [...waiters]) cb()
      for (const fn of [...releaseListeners]) fn(harness)
    },
    acquireWhenFree(harness, cap) {
      if (cap === undefined || running(harness) < cap) {
        acquire(harness)
        return Promise.resolve()
      }
      return new Promise((resolve) => {
        const check = () => {
          if (running(harness) >= cap) return
          waiters.delete(check)
          // Taken here, before the next waiter checks: the await resumes later.
          acquire(harness)
          resolve()
        }
        waiters.add(check)
      })
    },
    onRelease(fn) {
      releaseListeners.add(fn)
      return () => releaseListeners.delete(fn)
    }
  }
}

/** The non-run-specific configuration the spawn machinery reads live. */
export interface HarnessSpawnContext {
  home: string
  /** Sovereign data dir: private, hidden from every run. */
  dataDir: string
  /** Sovereign config dir: SUBAGENT.md, and private. */
  configDir?: string
  /** Read at every spawn, so a config change applies to the next process. */
  profiles: () => Record<string, HarnessProfile>
  endpoints: () => Record<string, ModelEndpoint>
  /** A secret store value by name. */
  secret: (name: string) => string | undefined
  /** A process's MCP set by role (`sessionMcpSpecs`): a thread process gets the thread set, a run the subagent set. */
  mcpServers: (role: 'thread' | 'subagent', opts: { cwd: string; sessionKey?: string }) => Record<string, McpServerSpec>
  /** Where to look for the CLIs and bwrap; default the process PATH. */
  pathEnv?: string
  /** The child's environment before filtering; default the process env. */
  env?: NodeJS.ProcessEnv
  /** Default HARNESS_ADAPTERS. */
  adapters?: Record<string, HarnessAdapter>
}

export interface HarnessSpawnRequest {
  /** A profile name in agentBackend.harnesses (not a claude one). */
  harness: string
  /** The requested cwd (must exist and pass the profile's guard). */
  cwd: string
  /** Overrides the profile's model. */
  model?: string
  /** Overrides the profile's endpoint (an `agentBackend.endpoints` name): a route's provider. */
  endpoint?: string
  /** The always-on rules text (subagent rules or thread rules), built once the
   *  adapter, the real cwd and the MCP set are resolved. */
  rules: (info: { adapter: HarnessAdapter; cwd: string; mcp: string[] }) => string
  /** The brief's task (one-shot runs); absent for a thread process. */
  task?: string
  /** The process carries a chat thread (`HarnessRun.thread`): it gets the thread MCP set. */
  thread?: boolean
  /** The thread's session key, sent to the Sovereign endpoint as `?session=`. */
  sessionKey?: string
  /** A dir the caller keeps after the process ends (the runner's run record). */
  keepDir: string
  /** Prefix for the scratch dir under os.tmpdir() (mode 0700; caller deletes). */
  tmpPrefix?: string
  /** The whole MCP set, in place of the context's (`ctx.mcpServers`); the same strip and wrap apply. */
  mcpServers?: Record<string, McpServerSpec>
  /** Tools and scopes the CLI must refuse; refused up front when the adapter cannot enforce it (`toolDeny`). */
  deny?: string[]
}

export interface PreparedHarnessProcess {
  harness: string
  adapter: HarnessAdapter
  profile: HarnessProfile
  /** The real path the process runs in. */
  cwd: string
  model?: string
  sandbox: 'bwrap' | 'harness' | 'none'
  /** 0700 scratch dir holding the brief/rules/config — delete when the process exits. */
  runDir: string
  keepDir: string
  exportFile: string
  /** The MCP set the process got (neutral form; the ACP form sits on `cmd.acp`). */
  mcp: Record<string, McpServerSpec>
  /** The adapter's prepared command. */
  cmd: HarnessCommand
  /** Final argv — cmd wrapped in bwrap when the sandbox calls for it. */
  command: string
  args: string[]
}

/**
 * Everything a harness process needs, validated and laid out: profile and
 * endpoint resolution, the cwd guard, sandbox selection, the CLI and bwrap
 * lookups, the scratch dir with the rules/brief files, the MCP set (the code
 * server's edit root narrowed to the cwd, the private `sovereign` endpoint
 * stripped for non-local runs and stdio servers bwrap-wrapped under
 * `sandbox: 'harness'`), the filtered env, the adapter's
 * command line, and the bwrap wrap itself.
 *
 * Throws (and removes the scratch dir) before anything runs when the request
 * cannot be served.
 */
export function prepareHarnessProcess(ctx: HarnessSpawnContext, req: HarnessSpawnRequest): PreparedHarnessProcess {
  const adapters = ctx.adapters ?? HARNESS_ADAPTERS
  const pathEnv = () => ctx.pathEnv ?? process.env.PATH
  const profiles = ctx.profiles()
  const named = profiles[req.harness]
  const profile = named && req.endpoint ? { ...named, endpoint: req.endpoint } : named
  if (!profile) {
    throw new Error(
      `agents_spawn: unknown harness ${req.harness} (configured: ${Object.keys(profiles).join(', ') || 'none'})`
    )
  }
  const adapter = adapters[profile.adapter]
  if (!adapter) {
    throw new Error(
      `agents_spawn: harness ${req.harness} (adapter ${profile.adapter}) runs as a claude subagent, not here`
    )
  }
  if (!req.cwd) throw new Error(`agents_spawn: harness ${req.harness} needs a cwd under its allowedRoots`)
  if (req.deny?.length && !adapter.toolDeny)
    throw new Error(`agents_spawn: harness ${req.harness} (adapter ${profile.adapter}) cannot enforce a tool deny list`)

  let endpoint: (ModelEndpoint & { apiKey?: string }) | undefined
  if (profile.endpoint) {
    const ep = ctx.endpoints()[profile.endpoint]
    if (!ep)
      throw new Error(
        `agents_spawn: harness ${req.harness} names endpoint ${profile.endpoint}, which agentBackend.endpoints lacks`
      )
    endpoint = { ...ep }
    if (ep.apiKeySecret) {
      const key = ctx.secret(ep.apiKeySecret)
      if (!key) throw new Error(`agents_spawn: secret ${ep.apiKeySecret} for endpoint ${profile.endpoint} is not set`)
      endpoint.apiKey = key
    }
  }
  const cwd = resolveHarnessCwd(req.cwd, {
    home: ctx.home,
    name: req.harness,
    allowedRoots: profile.allowedRoots ?? [],
    deniedRoots: [ctx.dataDir, ...(ctx.configDir ? [ctx.configDir] : [])],
    privateOk: !!endpoint?.local && !adapter.remote
  })
  const sandbox = profile.sandbox ?? 'bwrap'
  if (sandbox === 'harness' && !adapter.ownSandbox) {
    throw new Error(`agents_spawn: harness ${req.harness}: ${adapter.id} has no sandbox of its own (use sandbox bwrap)`)
  }
  const bin = profile.bin ? expandHome(profile.bin, ctx.home) : findBinary(adapter.bin, pathEnv(), ctx.home)
  if (!bin) throw new Error(`agents_spawn: the ${adapter.bin} CLI was not found (PATH, ~/.local/bin)`)
  const bwrap = sandbox === 'none' ? null : findBinary('bwrap', pathEnv(), ctx.home)
  if (sandbox !== 'none' && !bwrap)
    throw new Error(`agents_spawn: bwrap was not found; harness ${req.harness} needs it`)

  const model = req.model || profile.model
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), req.tmpPrefix ?? 'sovereign-harness-'))
  fs.chmodSync(runDir, 0o700)

  const cleanUp = () => fs.rmSync(runDir, { recursive: true, force: true })
  try {
    const hidden = [
      ctx.dataDir,
      ...(ctx.configDir ? [ctx.configDir] : []),
      ...(endpoint?.local && !adapter.remote ? [] : PRIVATE_ROOTS.map((r) => expandHome(r, ctx.home)))
    ]
    const configFile = profile.configFile ? expandHome(profile.configFile, ctx.home) : undefined
    const sandboxArgs = (writable: string[], adapterWritable?: string[]) =>
      bwrapArgs({ home: ctx.home, cwd, writable, hidden, adapterWritable, readable: configFile ? [configFile] : [] })

    let mcp =
      profile.mcp === false || !adapter.mcp
        ? {}
        : (req.mcpServers ?? ctx.mcpServers(req.thread ? 'thread' : 'subagent', { cwd, sessionKey: req.sessionKey }))
    // A harness process's symbol editor writes only where the process runs.
    if (mcp.code) mcp = { ...mcp, code: onlyEditRoot(mcp.code, cwd) }
    // Sovereign's own endpoint searches the user's private notes (embeddings):
    // only a run whose model stays on the user's machines gets it.
    if (!(endpoint?.local && !adapter.remote)) {
      const { sovereign: _private, ...rest } = mcp
      mcp = rest
    }
    // Devin's (and Codex's) own sandbox covers the commands it runs, not the MCP servers it starts.
    if (sandbox === 'harness' && bwrap) {
      const wrapped: Record<string, McpServerSpec> = {}
      for (const [name, s] of Object.entries(mcp)) {
        wrapped[name] =
          s.type === 'stdio' ? { ...s, command: bwrap, args: [...sandboxArgs([]), s.command, ...s.args] } : s
      }
      mcp = wrapped
    }
    const env = filterEnv(ctx.env ?? process.env)
    if (endpoint?.apiKey) env[ENDPOINT_KEY_ENV] = endpoint.apiKey
    Object.assign(env, profile.extraEnv ?? {})

    const briefFile = path.join(runDir, 'brief.md')
    const rules = req.rules({ adapter, cwd, mcp: Object.keys(mcp) })
    if (adapter.rulesFile) {
      const rulesFile = path.join(runDir, adapter.rulesFile)
      fs.mkdirSync(path.dirname(rulesFile), { recursive: true })
      fs.writeFileSync(rulesFile, rules + '\n', { mode: 0o600 })
    }
    fs.writeFileSync(
      briefFile,
      buildHarnessBrief({ rules: adapter.rulesFile ? undefined : rules, task: req.task ?? '' }),
      {
        mode: 0o600
      }
    )
    const exportFile = path.join(req.keepDir, 'export')
    const cmd = adapter.prepare({
      dir: runDir,
      keepDir: req.keepDir,
      cwd,
      briefFile,
      exportFile,
      home: ctx.home,
      bin,
      profile,
      model,
      endpoint,
      mcp,
      env,
      ...(req.deny?.length ? { deny: req.deny } : {}),
      ...(req.thread ? { thread: { rules } } : {})
    })
    let command = cmd.command
    let args = cmd.args
    if (sandbox === 'bwrap' && bwrap) {
      command = bwrap
      args = [...sandboxArgs([runDir, req.keepDir], adapter.writable), cmd.command, ...cmd.args]
    }
    return {
      harness: req.harness,
      adapter,
      profile,
      cwd,
      model,
      sandbox,
      runDir,
      keepDir: req.keepDir,
      exportFile,
      mcp,
      cmd,
      command,
      args
    }
  } catch (err) {
    cleanUp()
    throw err
  }
}

/** Spawn the prepared process in its own group (a stop kills the CLI and every command it started). */
export function spawnHarnessProcess(proc: PreparedHarnessProcess, stdin: 'pipe' | 'ignore' | number): ChildProcess {
  const child = spawnChild(proc.command, proc.args, {
    cwd: proc.cwd,
    env: proc.cmd.env,
    detached: true,
    stdio: [stdin, 'pipe', 'pipe']
  })
  if (child.pid) liveGroups.add(child.pid)
  installExitHook()
  return child
}
