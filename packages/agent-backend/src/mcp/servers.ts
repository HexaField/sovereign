// The MCP servers a session gets, decided once for every harness.
//
// `configuredMcpServers` builds the configured set (ad4m, semble, codegraph,
// code) from the config store. `sessionMcpServers(role, …)` picks a session's
// set from it by role: a thread, a subagent or a call. Claude Code takes the
// entries as they are; every other harness takes `sessionMcpSpecs`, the same
// set in the neutral `McpServerSpec` form.

import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import type { ConfigStore } from '@sovereign/config'

/** One MCP server in the neutral form every non-Claude harness translates. */
export type McpServerSpec =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'http'; url: string; headers?: Record<string, string> }

/** A Claude Code MCP entry: a spec plus Claude's own fields (`alwaysLoad`, optional `type`). */
export type McpEntry = Record<string, any>

/** The kind of session an MCP set is for. */
export type McpRole = 'thread' | 'subagent' | 'call'

/** MCP servers a subagent connects to, when configured. `sovereign` is the
 *  narrow subagent endpoint (browser + embeddings). */
export const SUBAGENT_MCP_SERVERS = ['codegraph', 'semble', 'code', 'sovereign']

/** Read the JWT token from the AD4M token file. Returns null if absent/unreadable. */
function readAd4mToken(tokenFile: string): string | null {
  try {
    const raw = fs.readFileSync(tokenFile, 'utf-8')
    return (JSON.parse(raw) as { token?: string }).token ?? null
  } catch {
    return null
  }
}

/** The built code-edit MCP server script, or null before `@sovereign/code-edit` is built. */
export function resolveCodeEditEntry(): string | null {
  try {
    return createRequire(import.meta.url).resolve('@sovereign/code-edit/mcp')
  } catch {
    return null
  }
}

/** Split a command line at whitespace; '…' and "…" keep their spaces. */
function commandArgv(cmd: string): string[] {
  return (cmd.match(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g) ?? []).map((t) => t.replace(/"([^"]*)"|'([^']*)'/g, '$1$2'))
}

/** A stdio server launched by `<NAME>_MCP_CMD` when set, else by `command args`. */
function stdioServer(cmdEnv: string, command: string, args: string[]): McpEntry {
  const cmd = (process.env[cmdEnv] ?? '').trim()
  if (!cmd) return { type: 'stdio', command, args, alwaysLoad: true }
  const parts = commandArgv(cmd)
  return { type: 'stdio', command: parts[0], args: parts.slice(1), alwaysLoad: true }
}

const isOff = (name: string): boolean => (process.env[name] ?? '').trim().toLowerCase() === 'off'

/**
 * The configured MCP servers. `sessionMcpServers` picks each session's set
 * from these.
 *
 * - `ad4m`: AD4M's own MCP endpoint (`ad4m.mcpUrl`), no Sovereign proxy hop,
 *   with the token from `<dataDir>/ad4m-token.json`.
 * - `semble`: code search. Off with SEMBLE_MCP=off; SEMBLE_MCP_CMD replaces the command.
 * - `codegraph`: structural code intelligence; only repos with a `.codegraph/`
 *   index answer. Off with CODEGRAPH_MCP=off; CODEGRAPH_MCP_CMD replaces the command.
 * - `code`: Sovereign's symbol editor (packages/code-edit), on the node running
 *   Sovereign with --liftoff-only (no V8 WASM out-of-memory, a faster first
 *   parse). Edits stay inside the cwd, the config directory and the org
 *   workspaces; each session adds its own cwd. Off with CODE_EDIT_MCP=off.
 *
 * `alwaysLoad: true` keeps a server's schemas in a Claude session from turn 1.
 */
export function configuredMcpServers(
  configStore: ConfigStore,
  dataDir: string,
  opts: {
    /** The default working directory: the code server may edit here. */
    cwd: string
    configDir?: string
    /** Workspace directories of the orgs: repos live here, whatever the cwd. */
    orgRoots?: string[]
    /** The code-edit MCP server script; null when it is not built. */
    codeEditEntry?: string | null
  }
): Record<string, McpEntry> {
  const servers: Record<string, McpEntry> = {}

  const ad4mMcpUrl = configStore.get<string>('ad4m.mcpUrl')?.trim() || ''
  if (ad4mMcpUrl) {
    const tokenFile = path.join(dataDir, 'ad4m-token.json')
    const token = readAd4mToken(tokenFile)
    if (token) {
      servers.ad4m = { type: 'http', url: ad4mMcpUrl, headers: { Authorization: `Bearer ${token}` } }
    } else {
      console.warn(
        '[sovereign] ad4m.mcpUrl is set but no token found at',
        tokenFile,
        '— skipping MCP injection. Complete AD4M auth first.'
      )
    }
  }

  if (!isOff('SEMBLE_MCP'))
    servers.semble = stdioServer('SEMBLE_MCP_CMD', 'uvx', ['--from', 'semble[mcp]==0.5.4', 'semble'])
  if (!isOff('CODEGRAPH_MCP')) servers.codegraph = stdioServer('CODEGRAPH_MCP_CMD', 'codegraph', ['serve', '--mcp'])

  const codeEditEntry = opts.codeEditEntry === undefined ? resolveCodeEditEntry() : opts.codeEditEntry
  if (!isOff('CODE_EDIT_MCP') && codeEditEntry) {
    const roots = [...new Set([opts.cwd, opts.configDir, ...(opts.orgRoots ?? [])].filter((r): r is string => !!r))]
    servers.code = {
      type: 'stdio',
      command: process.execPath,
      args: ['--liftoff-only', codeEditEntry, '--edit-roots', roots.join(path.delimiter)],
      alwaysLoad: true
    }
  }
  return servers
}

/**
 * The code server's config with `dir` added to its --edit-roots, unless a
 * root already holds it. A session's own cwd can sit outside every org.
 */
export function withEditRoot<T extends { args: string[] }>(server: T, dir: string): T {
  const at = server.args.indexOf('--edit-roots')
  if (at === -1) return server
  const roots = server.args[at + 1].split(path.delimiter).filter(Boolean)
  if (roots.some((r) => dir === r || dir.startsWith(r + path.sep))) return server
  const args = [...server.args]
  args[at + 1] = [...roots, dir].join(path.delimiter)
  return { ...server, args }
}

/** The code server's `--edit-roots` set to `cwd` alone. */
export function onlyEditRoot(spec: McpServerSpec, cwd: string): McpServerSpec {
  if (spec.type !== 'stdio') return spec
  const i = spec.args.indexOf('--edit-roots')
  if (i === -1) return spec
  const args = [...spec.args]
  args.splice(i + 1, 1, cwd)
  return { ...spec, args }
}

/**
 * The configured servers plus the user-scope ones from `~/.claude.json` (a
 * subagent's Claude `settingSources` skip them), filtered to
 * {@link SUBAGENT_MCP_SERVERS}.
 */
export function selectSubagentMcpServers(
  configured: Record<string, McpEntry>,
  claudeJsonPath: string
): Record<string, McpEntry> {
  let userScope: Record<string, McpEntry> = {}
  try {
    userScope = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')).mcpServers ?? {}
  } catch {
    /* no user-scope servers */
  }
  const all = { ...userScope, ...configured }
  const out: Record<string, McpEntry> = {}
  for (const name of SUBAGENT_MCP_SERVERS) if (all[name]) out[name] = all[name]
  return out
}

export interface SessionMcpOptions {
  /** The configured servers (`configuredMcpServers`). */
  configured: Record<string, McpEntry>
  /** The session's cwd: the code server may edit here too. */
  cwd?: string
  /** Sent as `?session=` so the Sovereign endpoint binds its tools to the caller. */
  sessionKey?: string
  /** This Sovereign server's origin; without it a session gets no `sovereign` server. */
  origin?: string
  /** `~/.claude.json`, whose user-scope servers a subagent also gets. */
  claudeJsonPath: string
}

/**
 * The MCP servers of a session, by role. The one definition every harness
 * uses.
 *
 * - `thread`: every configured server, the code server may edit in `cwd`, and
 *   `sovereign` at `/api/mcp?session=<key>`, which serves the caller's tools.
 * - `subagent`: codegraph, semble and code (plus the user-scope ones), and
 *   `sovereign` at `/api/mcp/subagent` (browser + embeddings).
 * - `call`: `sovereign` at `/api/mcp?session=<key>` alone; the server answers a
 *   call session with the call tools only.
 *
 * A configured `sovereign` entry never passes: it is this server's own, or none.
 */
export function sessionMcpServers(role: McpRole, opts: SessionMcpOptions): Record<string, McpEntry> {
  const servers: Record<string, McpEntry> = role === 'call' ? {} : { ...opts.configured }
  delete servers.sovereign
  if (opts.cwd && servers.code) servers.code = withEditRoot(servers.code as { args: string[] }, opts.cwd)
  if (opts.origin) {
    const query = opts.sessionKey ? `?session=${encodeURIComponent(opts.sessionKey)}` : ''
    const url = role === 'subagent' ? `${opts.origin}/api/mcp/subagent` : `${opts.origin}/api/mcp${query}`
    servers.sovereign = { type: 'http', url, alwaysLoad: true }
  }
  return role === 'subagent' ? selectSubagentMcpServers(servers, opts.claudeJsonPath) : servers
}

/** Claude Code MCP entries as neutral specs. */
export function toMcpServerSpecs(entries: Record<string, McpEntry>): Record<string, McpServerSpec> {
  const out: Record<string, McpServerSpec> = {}
  for (const [name, e] of Object.entries(entries)) {
    if (e?.url) {
      out[name] = { type: 'http', url: e.url, ...(e.headers ? { headers: { ...e.headers } } : {}) }
    } else if (e?.command) {
      out[name] = { type: 'stdio', command: e.command, args: [...(e.args ?? [])], env: { ...e.env } }
    }
  }
  return out
}

/** {@link sessionMcpServers} in the neutral form. */
export function sessionMcpSpecs(role: McpRole, opts: SessionMcpOptions): Record<string, McpServerSpec> {
  return toMcpServerSpecs(sessionMcpServers(role, opts))
}
