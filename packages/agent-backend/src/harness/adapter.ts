// One CLI agent harness, adapted to Sovereign's runner (runner.ts).

import type { HarnessProfile, ModelEndpoint } from '@sovereign/config'
import type { HarnessRouteCapability, ParsedTurn } from '@sovereign/core'
import type { AcpConnection, AcpMcpServer } from './acp.js'
import type { McpServerSpec } from '../mcp/servers.js'

/** The env var a run's endpoint key travels in; per-run configs reference it, never the key. */
export const ENDPOINT_KEY_ENV = 'SOVEREIGN_ENDPOINT_API_KEY'

export interface HarnessRun {
  /** Per-run dir (mode 0700, deleted after the run): the brief and the CLI's config. */
  dir: string
  /** Kept after the run: `<dataDir>/agent-backend/harness/<runId>/`. */
  keepDir: string
  /** The real path the run works in. */
  cwd: string
  briefFile: string
  /** In keepDir: the transcript or last-message file the adapter asks the CLI to write. */
  exportFile: string
  home: string
  bin: string
  profile: HarnessProfile
  /** The spawn's model, else the profile's. */
  model?: string
  endpoint?: ModelEndpoint & { apiKey?: string }
  /** Empty when the profile turns MCP off. */
  mcp: Record<string, McpServerSpec>
  /** Already filtered to the allowlist, with the endpoint key and extraEnv. */
  env: NodeJS.ProcessEnv
  /** Tools and scopes the CLI must refuse (its own permission rule syntax); only for a `toolDeny` adapter. */
  deny?: string[]
  /** The process carries a chat thread, not a one-shot run, so `prepare` returns `acp`. `rules` are the thread's
   *  rules, for an adapter with no `rulesFile` to hand to its CLI. */
  thread?: { rules: string }
}

export interface HarnessCommand {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  /** Fed to the CLI's stdin. */
  stdinFile?: string
  /** The CLI is an ACP server (acp.ts): the runner sends it the prompt over stdio and reads its updates.
   *  `connect` gives a CLI with a protocol of its own the same face (pi-rpc.ts). */
  acp?: {
    prompt: string
    mcpServers: AcpMcpServer[]
    connect?: (io: { write: (line: string) => void }) => AcpConnection
    /** `authenticate` with this method id after `initialize`: the CLI takes the API key from its env. */
    authMethod?: string
    /** `session/set_config_option` (config id → value) on each new or loaded session: the model, for a CLI
     *  with no model flag in ACP mode. */
    config?: Record<string, string>
    /** Put before the first prompt of a new thread session: the thread rules, for a CLI with no rules flag. */
    preamble?: string
    /** How to log in, added to the CLI's not-logged-in refusal. */
    loginHint?: string
  }
  /** Written first into the run's stderr.log (a fallback the adapter took). */
  notice?: string
}

export interface HarnessAdapter {
  id: HarnessProfile['adapter']
  /** The executable looked up on PATH and in ~/.local/bin. */
  bin: string
  /** Calls a service of its own whatever the endpoint (Devin): never gets a private cwd. */
  remote: boolean
  /** Can use the subagent MCP set. */
  mcp: boolean
  /** Has a sandbox of its own for `sandbox: 'harness'`. */
  ownSandbox: boolean
  /** Can carry a long-lived thread session (thread.ts), over ACP or a `connect` of its own.
   *  `threadBackendKindFor` maps these adapters to the 'acp' kind. */
  threadCapable?: boolean
  /** What it can drive in an agent route (providers by protocol, vendor, credential) and in which roles. */
  route: HarnessRouteCapability
  /** Model ids the adapter can run, beyond the profile's `model`. */
  models?: string[]
  /** Home-relative paths the CLI must write under `sandbox: 'bwrap'` (its own state). */
  writable?: string[]
  /** Run-dir-relative file the CLI reads as an always-on rule, kept across its own compaction, when the CLI
   *  also loads the repo AGENTS.md itself. The runner writes the subagent rules there and leaves them, and the
   *  repo context, out of the brief. */
  rulesFile?: string
  /** Turns `run.deny` into a rule the CLI itself enforces (Devin: deny entries in a per-run config). A spawn
   *  that asks for a deny list on an adapter without it is refused. */
  toolDeny?: boolean
  /** Writes the run's config into `run.dir`; returns the command line. */
  prepare(run: HarnessRun): HarnessCommand
  /** The final report from stdout and/or the export file. */
  report(stdout: string, exportFile: string): string
  /** The run's assistant turns (text, reasoning, tool calls), from stdout and/or the export file;
   *  `at` stands in for times the transcript lacks. Without it, the subagent view shows stdout. */
  transcript?(stdout: string, exportFile: string, at: number): ParsedTurn[]
  /** stdout is the model's text as it writes it (not JSON events): streamed live into the subagent view. */
  textStdout?: boolean
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')

/** Without ANSI codes and CRs. */
export function plainText(s: string): string {
  return s.replace(ANSI_RE, '').replace(/\r/g, '')
}

export function requireEndpoint(run: HarnessRun, id: string): ModelEndpoint & { apiKey?: string } {
  if (!run.endpoint) throw new Error(`agents_spawn: harness ${id} needs a profile endpoint (agentBackend.endpoints)`)
  return run.endpoint
}

export function requireModel(run: HarnessRun, id: string): string {
  if (!run.model) throw new Error(`agents_spawn: harness ${id} needs a model (profile model or agents_spawn model)`)
  return run.model
}

/**
 * The vendor behind an OpenAI-compatible cloud endpoint whose dialect needs care, by its host:
 * - `gemini` (generativelanguage.googleapis.com): a tool call carries a thought signature the next request must
 *   send back unchanged, or the API refuses it (400). The OpenAI-compatible endpoint keeps it in
 *   `extra_content.google`, which a generic client drops, so the CLIs speak Google's own API instead.
 * - `xai` (*.x.ai, *.grok.com): refuses `stop`, `presence_penalty` and `frequency_penalty` (400) and routes
 *   prompt caching by the `x-grok-conv-id` header, so the CLIs get xAI's dialect and a conversation id.
 * Anything else (a local llama.cpp server, a proxy) is left as is.
 */
export function endpointVendor(endpoint: Pick<ModelEndpoint, 'api' | 'baseUrl'>): 'gemini' | 'xai' | undefined {
  if (endpoint.api !== 'openai') return undefined
  let host: string
  try {
    host = new URL(endpoint.baseUrl).hostname.toLowerCase()
  } catch {
    return undefined
  }
  if (host === 'generativelanguage.googleapis.com') return 'gemini'
  if (['x.ai', 'grok.com'].some((d) => host === d || host.endsWith(`.${d}`))) return 'xai'
  return undefined
}

/** The Gemini API's own base (`…/v1beta`) for its OpenAI-compatible one (`…/v1beta/openai/`). */
export function geminiNativeBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/openai$/, '')
}
