// Antigravity CLI (Google's `agy`, 1.6). `agy acp --dangerously-skip-permissions
// --disable-telemetry`: an ACP server over stdio (acp.ts), for a run and for a
// thread. `agy acp` has no model flag: the model goes as the ACP config option
// `model` (`session/set_config_option`) on each session. The MCP servers go in
// `session/new`. It runs on the Google sign-in (`agy login`, kept in the OS
// keyring), or, routed on the Gemini API provider, on the endpoint's key:
// GEMINI_API_KEY in the child env and ACP `authenticate` with `gemini-api-key`.
// Either way it calls Google's own service. It keeps its state in ~/.gemini.
// https://antigravity.google/docs/cli

import fs from 'node:fs'
import { acpMcpServers } from '../acp.js'
import { plainText, type HarnessAdapter } from '../adapter.js'

export const ANTIGRAVITY_LOGIN_HINT =
  'run `agy login`, or route it on the Google provider with the gemini-api-key secret'

export const antigravityAdapter: HarnessAdapter = {
  id: 'antigravity',
  bin: 'agy',
  remote: true,
  mcp: true,
  ownSandbox: false,
  threadCapable: true,
  // Google's models: on the Antigravity sign-in, or the Gemini API provider's key.
  route: {
    label: 'Antigravity',
    protocols: [],
    vendors: ['google'],
    credentials: ['login', 'apiKey'],
    logins: ['antigravity'],
    roles: ['thread', 'subagent'],
    remote: true
  },
  writable: ['.gemini'],

  prepare(run) {
    const apiKey = run.endpoint?.apiKey
    const env = { ...run.env, ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}) }
    return {
      command: run.bin,
      args: ['acp', '--dangerously-skip-permissions', '--disable-telemetry', ...(run.profile.extraArgs ?? [])],
      env,
      acp: {
        prompt: run.thread ? '' : fs.readFileSync(run.briefFile, 'utf8'),
        mcpServers: acpMcpServers(run.mcp),
        ...(apiKey ? { authMethod: 'gemini-api-key' } : {}),
        ...(run.model ? { config: { model: run.model } } : {}),
        ...(run.thread ? { preamble: run.thread.rules } : {}),
        loginHint: ANTIGRAVITY_LOGIN_HINT
      }
    }
  },

  // ACP runs report their last message; this is only the fallback.
  report(stdout) {
    return plainText(stdout).trim()
  }
}
