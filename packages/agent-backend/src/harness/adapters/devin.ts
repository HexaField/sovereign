// Devin CLI (Cognition). `devin --config <executor.json> acp --model <m>`: an
// ACP server over stdio (acp.ts), so the runner sees its messages, thoughts
// and tool calls as they happen. The MCP servers go in `session/new`;
// `--sandbox` does nothing in ACP mode, DEVIN_SANDBOX=true does; ACP mode
// checks no workspace trust. A CLI without `acp` runs
// `devin --config <executor.json> -p --prompt-file …` instead (stdout as text,
// the ATIF export as the transcript, the cwd added to the trust file).
// Always talks to Cognition's service, under the Devin login: no endpoints.
// XDG_CONFIG_HOME=<run dir>/config keeps the user's own Devin config (and its
// MCP servers) out; print mode reads its MCP servers from there.

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { acpMcpServers } from '../acp.js'
import { plainText, type HarnessAdapter } from '../adapter.js'
import { atifTurns } from '../transcript.js'

/** Whether `bin` has the `acp` subcommand (an older CLI would print its main help, or fail). */
export function devinHasAcp(bin: string, env: NodeJS.ProcessEnv): boolean {
  const r = spawnSync(bin, ['acp', '--help'], { env, encoding: 'utf8', timeout: 15_000 })
  return r.status === 0 && /Usage: \S*devin acp/.test(r.stdout ?? '')
}

/** The last non-empty agent message in Devin's ATIF export, if it has one. */
function lastAgentMessage(exportFile: string): string | undefined {
  try {
    const steps = JSON.parse(fs.readFileSync(exportFile, 'utf8'))?.steps
    if (!Array.isArray(steps)) return undefined
    for (let i = steps.length - 1; i >= 0; i--) {
      const m = steps[i]?.source === 'agent' ? steps[i].message : undefined
      if (typeof m === 'string' && m.trim()) return m.trim()
    }
  } catch {
    /* no export: fall back to stdout */
  }
  return undefined
}

/** Add `dir` to Devin's workspace trust file (`{ trusted_paths: [...] }`), atomically, keeping every other entry. */
export function trustWorkspace(trustFile: string, dir: string): void {
  let data: { trusted_paths?: string[]; [k: string]: unknown } = {}
  if (fs.existsSync(trustFile)) data = JSON.parse(fs.readFileSync(trustFile, 'utf8'))
  const paths = Array.isArray(data.trusted_paths) ? data.trusted_paths : []
  if (paths.includes(dir)) return
  fs.mkdirSync(path.dirname(trustFile), { recursive: true })
  const tmp = `${trustFile}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ ...data, trusted_paths: [...paths, dir] }, null, 2) + '\n')
  fs.renameSync(tmp, trustFile)
}

const SANDBOX_WARNING_RE = /^Warning: --sandbox always uses /

/**
 * The answer in `devin -p` stdout: without the login banner ("Logged in as …"
 * up to the first blank line), the sandbox warning, ANSI codes and CRs.
 */
export function stripDevinBanner(stdout: string): string {
  const lines = plainText(stdout).split('\n')
  let i = 0
  for (;;) {
    while (i < lines.length && lines[i].trim() === '') i++
    if (i >= lines.length) break
    if (SANDBOX_WARNING_RE.test(lines[i])) {
      i++
    } else if (lines[i].startsWith('Logged in as ')) {
      const blank = lines.findIndex((l, j) => j > i && l.trim() === '')
      // Banner lines carry no sentences; without a blank line only the login line goes.
      i = blank !== -1 && blank - i <= 4 ? blank : i + 1
    } else break
  }
  return lines.slice(i).join('\n').trim()
}

function expandHome(p: string, home: string): string {
  return p.replace(/^~(?=\/|$)/, home)
}

/**
 * A copy of the executor config in `dir` with `deny` added to `permissions.deny`. Devin applies deny before
 * allow, and refuses a denied tool itself (no permission request reaches the ACP client).
 */
function withDeny(configFile: string, deny: string[], dir: string): string {
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8')) as {
    permissions?: { deny?: string[]; [k: string]: unknown }
    [k: string]: unknown
  }
  const permissions = config.permissions ?? {}
  const denied = Array.isArray(permissions.deny) ? permissions.deny : []
  const out = path.join(dir, 'executor.json')
  fs.writeFileSync(
    out,
    JSON.stringify({ ...config, permissions: { ...permissions, deny: [...denied, ...deny] } }, null, 2),
    { mode: 0o600 }
  )
  return out
}

export const devinAdapter: HarnessAdapter = {
  id: 'devin',
  bin: 'devin',
  remote: true,
  mcp: true,
  ownSandbox: true,
  threadCapable: true,
  // Cognition's models, on the Devin login only (no endpoint).
  route: {
    label: 'Devin',
    protocols: [],
    vendors: ['cognition'],
    credentials: ['login'],
    logins: ['devin'],
    roles: ['thread', 'subagent'],
    remote: true
  },
  writable: ['.local/share/devin', '.cache/devin'],
  // $XDG_CONFIG_HOME/devin/AGENTS.md: Devin's user-level rule, beside the repo's AGENTS.md (each cut to 16 KB).
  rulesFile: 'config/devin/AGENTS.md',
  // `--config` takes one file: a deny list goes into a per-run copy of the executor config.
  toolDeny: true,

  prepare(run) {
    if (!run.profile.configFile) {
      throw new Error('agents_spawn: harness devin needs a configFile (the locked-down executor config)')
    }
    if (run.endpoint) throw new Error('agents_spawn: harness devin takes no endpoint (it runs on the Devin login)')
    const profileConfig = expandHome(run.profile.configFile, run.home)
    if (!fs.existsSync(profileConfig))
      throw new Error(`agents_spawn: devin executor config ${profileConfig} is missing`)
    if (!run.model) throw new Error('agents_spawn: harness devin needs a model')
    const configFile = run.deny?.length ? withDeny(profileConfig, run.deny, run.dir) : profileConfig

    const configHome = path.join(run.dir, 'config')
    fs.mkdirSync(path.join(configHome, 'devin'), { recursive: true })
    const sandbox = run.profile.sandbox === 'harness'
    const env = { ...run.env, XDG_CONFIG_HOME: configHome }

    if (devinHasAcp(run.bin, env)) {
      return {
        command: run.bin,
        args: ['--config', configFile, ...(run.profile.extraArgs ?? []), 'acp', '--model', run.model],
        env: { ...env, ...(sandbox ? { DEVIN_SANDBOX: 'true' } : {}) },
        acp: { prompt: fs.readFileSync(run.briefFile, 'utf8'), mcpServers: acpMcpServers(run.mcp) }
      }
    }

    const mcpServers: Record<string, unknown> = {}
    for (const [name, s] of Object.entries(run.mcp)) {
      mcpServers[name] =
        s.type === 'stdio'
          ? { command: s.command, args: s.args, env: s.env }
          : { url: s.url, transport: 'http', ...(s.headers ? { headers: s.headers } : {}) }
    }
    fs.writeFileSync(path.join(configHome, 'devin', 'mcp_config.json'), JSON.stringify({ mcpServers }, null, 2), {
      mode: 0o600
    })
    // `devin -p` refuses an untrusted directory.
    trustWorkspace(path.join(run.home, '.local', 'share', 'devin', 'cli', 'trusted_workspaces.json'), run.cwd)

    return {
      command: run.bin,
      args: [
        '--config',
        configFile,
        '-p',
        '--prompt-file',
        run.briefFile,
        '--model',
        run.model,
        ...(sandbox ? ['--sandbox'] : []),
        // `--export` writes the transcript as ATIF JSON, whatever the file name.
        '--export',
        run.exportFile,
        ...(run.profile.extraArgs ?? [])
      ],
      env,
      notice: `${run.bin} has no acp subcommand: running devin -p (no live tool calls; the transcript comes from --export at exit)`
    }
  },

  // Print mode only (ACP runs report their last message): stdout runs every
  // progress remark into the report with no line break; the export holds the
  // final agent message on its own.
  report(stdout, exportFile) {
    return lastAgentMessage(exportFile) ?? stripDevinBanner(stdout)
  },

  // Print mode: the export is written when the run ends; until then the view streams stdout.
  transcript(_stdout, exportFile) {
    return atifTurns(exportFile)
  },

  textStdout: true
}
