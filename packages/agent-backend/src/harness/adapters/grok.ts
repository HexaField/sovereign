// Grok Build (xAI's `grok` CLI, 1.0). `grok agent [-m <model>] --always-approve
// --no-leader stdio`: an ACP server over stdio (acp.ts), for a run and for a
// thread. The MCP servers go in `session/new`. It runs on the grok.com login
// (~/.grok/auth.json), or, routed on the xAI API provider, on the endpoint's key:
// XAI_API_KEY in the child env (it wins over the login) and ACP `authenticate`
// with `xai.api_key`. Either way it calls xAI's own service, so the endpoint's
// base URL is not passed on. `--no-leader`: one agent per process, never a
// shared leader another client started. The CLI keeps its sessions and logs in
// ~/.grok and reads ~/.grok/config.toml and the repo's AGENTS.md itself.
// https://docs.grok.com (Grok Build), ~/.grok/README.md of an install.

import fs from 'node:fs'
import { acpMcpServers } from '../acp.js'
import { plainText, type HarnessAdapter } from '../adapter.js'

export const GROK_LOGIN_HINT = 'run `grok login`, or route it on the xAI provider with the xai-api-key secret'

export const grokAdapter: HarnessAdapter = {
  id: 'grok',
  bin: 'grok',
  remote: true,
  mcp: true,
  ownSandbox: false,
  threadCapable: true,
  // xAI's models: on the grok login, or the xAI API provider's key.
  route: {
    label: 'Grok Build',
    protocols: [],
    vendors: ['xai'],
    credentials: ['login', 'apiKey'],
    logins: ['grok'],
    roles: ['thread', 'subagent'],
    remote: true
  },
  writable: ['.grok'],

  prepare(run) {
    const apiKey = run.endpoint?.apiKey
    const env = { ...run.env, ...(apiKey ? { XAI_API_KEY: apiKey } : {}) }
    return {
      command: run.bin,
      args: [
        'agent',
        ...(run.model ? ['-m', run.model] : []),
        '--always-approve',
        '--no-leader',
        ...(run.profile.extraArgs ?? []),
        'stdio'
      ],
      env,
      acp: {
        prompt: run.thread ? '' : fs.readFileSync(run.briefFile, 'utf8'),
        mcpServers: acpMcpServers(run.mcp),
        ...(apiKey ? { authMethod: 'xai.api_key' } : {}),
        ...(run.thread ? { preamble: run.thread.rules } : {}),
        loginHint: GROK_LOGIN_HINT
      }
    }
  },

  // ACP runs report their last message; this is only the fallback.
  report(stdout) {
    return plainText(stdout).trim()
  }
}
