import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HarnessProfile } from '@sovereign/config'
import { threadBackendKindFor } from '@sovereign/core'
import { ENDPOINT_KEY_ENV, type HarnessRun } from './adapter.js'
import { HARNESS_ADAPTERS } from './runner.js'
import { codexAdapter, tomlConfig } from './adapters/codex.js'
import { devinAdapter, stripDevinBanner, trustWorkspace } from './adapters/devin.js'
import { opencodeAdapter, opencodeReport } from './adapters/opencode.js'
import { piAdapter } from './adapters/pi.js'
import { grokAdapter } from './adapters/grok.js'
import { antigravityAdapter } from './adapters/antigravity.js'
import { acpMcpServers } from './acp.js'
import { sessionMcpSpecs, toMcpServerSpecs, type McpServerSpec } from '../mcp/servers.js'

let tmp: string
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-adapters-')))
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

const MCP: Record<string, McpServerSpec> = {
  codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'], env: {} },
  code: { type: 'stdio', command: 'node', args: ['mcp.js', '--edit-roots', '/w/repo'], env: { A: 'b' } },
  sovereign: { type: 'http', url: 'http://localhost:5801/api/mcp/subagent' }
}

function run(profile: Partial<HarnessProfile> & Pick<HarnessProfile, 'adapter'>, extra: Partial<HarnessRun> = {}) {
  const dir = path.join(tmp, 'run')
  const keepDir = path.join(tmp, 'keep')
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(keepDir, { recursive: true })
  return {
    dir,
    keepDir,
    cwd: '/w/repo',
    briefFile: path.join(dir, 'brief.md'),
    exportFile: path.join(keepDir, 'export'),
    home: path.join(tmp, 'home'),
    bin: '/opt/bin/x',
    profile: { sandbox: 'bwrap', ...profile } as HarnessProfile,
    model: profile.model,
    mcp: MCP,
    env: { PATH: '/usr/bin', HOME: '/h' },
    ...extra
  } satisfies HarnessRun
}

describe('thread capability', () => {
  it('agrees with threadBackendKindFor: exactly the threadCapable adapters map to acp', () => {
    for (const [id, adapter] of Object.entries(HARNESS_ADAPTERS)) {
      expect(threadBackendKindFor({ adapter: id }), id).toBe(adapter.threadCapable ? 'acp' : null)
    }
    expect(devinAdapter.threadCapable).toBe(true)
    expect(opencodeAdapter.threadCapable).toBe(true)
    expect(piAdapter.threadCapable).toBe(true)
    expect(grokAdapter.threadCapable).toBe(true)
    expect(antigravityAdapter.threadCapable).toBe(true)
    expect(HARNESS_ADAPTERS.grok).toBe(grokAdapter)
    expect(HARNESS_ADAPTERS.antigravity).toBe(antigravityAdapter)
    expect(opencodeAdapter.route.roles).toEqual(['thread', 'subagent'])
    expect(piAdapter.route.roles).toEqual(['thread', 'subagent'])
    expect(codexAdapter.route.roles).toEqual(['subagent'])
  })
})

describe('a thread on a local endpoint', () => {
  const endpoint = { api: 'openai' as const, baseUrl: 'http://studio.example:8080/v1', local: true }
  const thread = { rules: 'Answer in the message.' }

  it('runs `opencode acp`, with the run config and the thread rules as instructions', () => {
    const r = run({ adapter: 'opencode', model: 'qwen3', endpoint: 'studio' }, { endpoint, thread })
    const cmd = opencodeAdapter.prepare(r)
    expect(cmd.args).toEqual(['acp'])
    // The MCP servers are in the config: passing them in session/new as well would start them twice.
    expect(cmd.acp).toMatchObject({ mcpServers: [] })
    const config = JSON.parse(fs.readFileSync(cmd.env.OPENCODE_CONFIG!, 'utf8'))
    expect(config.model).toBe('sovereign/qwen3')
    expect(config.provider.sovereign.options.baseURL).toBe(endpoint.baseUrl)
    expect(Object.keys(config.mcp)).toEqual(Object.keys(MCP))
    expect(config.permission.bash['git commit*']).toBe('deny')
    expect(fs.readFileSync(config.instructions[0], 'utf8')).toContain('Answer in the message.')
    expect(cmd.env.XDG_DATA_HOME).toBe(path.join(r.keepDir, 'opencode-data'))
  })

  it('runs `pi --mode rpc`, with the thread rules appended and no extensions', () => {
    const r = run({ adapter: 'pi', model: 'qwen3', endpoint: 'studio' }, { endpoint, thread })
    const cmd = piAdapter.prepare(r)
    expect(cmd.args.slice(0, 6)).toEqual(['--mode', 'rpc', '--provider', 'sovereign', '--model', 'qwen3'])
    expect(cmd.args).toContain('--no-extensions')
    // Pi loads the repo's AGENTS.md itself: the thread keeps it.
    expect(cmd.args).not.toContain('--no-context-files')
    expect(cmd.args[cmd.args.indexOf('--session-dir') + 1]).toBe(path.join(r.keepDir, 'sessions'))
    const rules = cmd.args[cmd.args.indexOf('--append-system-prompt') + 1]!
    expect(fs.readFileSync(rules, 'utf8')).toContain('Answer in the message.')
    expect(typeof cmd.acp?.connect).toBe('function')
    expect(cmd.env.PI_CODING_AGENT_DIR).toBe(path.join(r.dir, 'pi'))
  })
})

describe('the neutral MCP specs', () => {
  it('turns the subagent set into neutral specs', () => {
    const configured = {
      codegraph: { command: 'codegraph', args: ['serve', '--mcp'], alwaysLoad: true },
      code: { type: 'stdio', command: 'node', args: ['mcp.js', '--edit-roots', '/cfg:/orgs'], alwaysLoad: true },
      ad4m: { type: 'http', url: 'http://ad4m' }
    }
    const claudeJsonPath = path.join(tmp, 'none.json')
    const out = sessionMcpSpecs('subagent', {
      configured,
      cwd: '/cfg/repo',
      claudeJsonPath,
      origin: 'http://localhost:4100'
    })
    expect(out).toEqual({
      codegraph: { type: 'stdio', command: 'codegraph', args: ['serve', '--mcp'], env: {} },
      code: { type: 'stdio', command: 'node', args: ['mcp.js', '--edit-roots', '/cfg:/orgs'], env: {} },
      sovereign: { type: 'http', url: 'http://localhost:4100/api/mcp/subagent' }
    })
  })

  it('maps sse and http entries to http, keeping headers', () => {
    expect(toMcpServerSpecs({ a: { type: 'sse', url: 'u', headers: { X: '1' } }, b: { url: 'v' } })).toEqual({
      a: { type: 'http', url: 'u', headers: { X: '1' } },
      b: { type: 'http', url: 'v' }
    })
  })
})

/** A fake `devin`: `acp --help` prints the subcommand's usage, or (an older CLI) the main help. */
function fakeDevin(withAcp: boolean): string {
  const bin = path.join(tmp, withAcp ? 'devin' : 'devin-old')
  const usage = withAcp ? 'Usage: devin acp [OPTIONS]' : 'Usage: devin [OPTIONS] [PROMPT]'
  fs.writeFileSync(bin, `#!/bin/sh\n[ "$1" = acp ] && echo "${usage}"\nexit 0\n`, { mode: 0o755 })
  return bin
}

describe('devin adapter', () => {
  it('runs `devin acp` with the executor config and model, the brief as the prompt and the MCP set for session/new', () => {
    const configFile = path.join(tmp, 'executor.json')
    fs.writeFileSync(configFile, '{}')
    fs.writeFileSync(path.join(tmp, 'run-brief.md'), 'The brief.')
    const r = run(
      { adapter: 'devin', model: 'swe-2-high', sandbox: 'harness', configFile, extraArgs: ['--x'] },
      { bin: fakeDevin(true), briefFile: path.join(tmp, 'run-brief.md') }
    )
    const cmd = devinAdapter.prepare(r)
    expect(cmd.command).toBe(r.bin)
    // Global flags go before the subcommand; `--sandbox` does nothing in ACP mode, DEVIN_SANDBOX does.
    expect(cmd.args).toEqual(['--config', configFile, '--x', 'acp', '--model', 'swe-2-high'])
    expect(cmd.env).toEqual({
      PATH: '/usr/bin',
      HOME: '/h',
      XDG_CONFIG_HOME: path.join(r.dir, 'config'),
      DEVIN_SANDBOX: 'true'
    })
    expect(cmd.acp).toEqual({
      prompt: 'The brief.',
      mcpServers: [
        { name: 'codegraph', command: 'codegraph', args: ['serve', '--mcp'], env: [] },
        {
          name: 'code',
          command: 'node',
          args: ['mcp.js', '--edit-roots', '/w/repo'],
          env: [{ name: 'A', value: 'b' }]
        },
        { type: 'http', name: 'sovereign', url: 'http://localhost:5801/api/mcp/subagent', headers: [] }
      ]
    })
    expect(cmd.notice).toBeUndefined()
    // ACP mode checks no workspace trust and reads no MCP config file.
    expect(fs.existsSync(path.join(r.home, '.local', 'share', 'devin'))).toBe(false)
    expect(fs.existsSync(path.join(r.dir, 'config', 'devin', 'mcp_config.json'))).toBe(false)
    const bwrapped = devinAdapter.prepare(
      run({ adapter: 'devin', model: 'm', configFile }, { bin: fakeDevin(true), briefFile: r.briefFile })
    )
    expect(bwrapped.env.DEVIN_SANDBOX).toBeUndefined()
  })

  it('adds a run deny list to a per-run copy of the executor config and passes that copy to --config', () => {
    const configFile = path.join(tmp, 'executor.json')
    const base = {
      permission_mode: 'dangerous',
      read_config_from: { agents_standard: true },
      permissions: { allow: ['Read(**)', 'Write(**)'], deny: ['Exec(gh)'], ask: [] }
    }
    fs.writeFileSync(configFile, JSON.stringify(base))
    const r = run(
      { adapter: 'devin', model: 'swe-2-high', sandbox: 'harness', configFile },
      { bin: fakeDevin(true), briefFile: path.join(tmp, 'run-brief.md'), deny: ['edit', 'exec', 'Write(**)'] }
    )
    fs.writeFileSync(r.briefFile, 'b')
    const cmd = devinAdapter.prepare(r)
    const runConfig = path.join(r.dir, 'executor.json')
    expect(cmd.args).toEqual(['--config', runConfig, 'acp', '--model', 'swe-2-high'])
    expect(JSON.parse(fs.readFileSync(runConfig, 'utf8'))).toEqual({
      ...base,
      permissions: { ...base.permissions, deny: ['Exec(gh)', 'edit', 'exec', 'Write(**)'] }
    })
    expect(fs.statSync(runConfig).mode & 0o777).toBe(0o600)
    // The user's executor config is left as it was.
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).toEqual(base)
  })

  it('falls back to print mode, saying so, for a CLI without acp: executor config, own sandbox, model, export and a per-run MCP config', () => {
    const configFile = path.join(tmp, 'executor.json')
    fs.writeFileSync(configFile, '{}')
    const r = run(
      { adapter: 'devin', model: 'swe-2-high', sandbox: 'harness', configFile, extraArgs: ['--x'] },
      { bin: fakeDevin(false) }
    )
    const cmd = devinAdapter.prepare(r)
    expect(cmd.command).toBe(r.bin)
    expect(cmd.acp).toBeUndefined()
    expect(cmd.notice).toMatch(/has no acp subcommand: running devin -p/)
    expect(cmd.args).toEqual([
      '--config',
      configFile,
      '-p',
      '--prompt-file',
      r.briefFile,
      '--model',
      'swe-2-high',
      '--sandbox',
      '--export',
      r.exportFile,
      '--x'
    ])
    expect(cmd.env).toEqual({ PATH: '/usr/bin', HOME: '/h', XDG_CONFIG_HOME: path.join(r.dir, 'config') })
    expect(JSON.parse(fs.readFileSync(path.join(r.dir, 'config', 'devin', 'mcp_config.json'), 'utf8'))).toEqual({
      mcpServers: {
        codegraph: { command: 'codegraph', args: ['serve', '--mcp'], env: {} },
        code: { command: 'node', args: ['mcp.js', '--edit-roots', '/w/repo'], env: { A: 'b' } },
        sovereign: { url: 'http://localhost:5801/api/mcp/subagent', transport: 'http' }
      }
    })
    // The cwd is trusted in Devin's own trust file.
    const trust = path.join(r.home, '.local', 'share', 'devin', 'cli', 'trusted_workspaces.json')
    expect(JSON.parse(fs.readFileSync(trust, 'utf8')).trusted_paths).toEqual(['/w/repo'])
  })

  it('leaves out --sandbox under bwrap, writes an empty MCP set without MCP, and needs its executor config', () => {
    const configFile = path.join(tmp, 'executor.json')
    fs.writeFileSync(configFile, '{}')
    const r = run({ adapter: 'devin', model: 'swe-2-medium', configFile }, { mcp: {}, bin: fakeDevin(false) })
    expect(devinAdapter.prepare(r).args).not.toContain('--sandbox')
    expect(JSON.parse(fs.readFileSync(path.join(r.dir, 'config', 'devin', 'mcp_config.json'), 'utf8'))).toEqual({
      mcpServers: {}
    })
    expect(() => devinAdapter.prepare(run({ adapter: 'devin', configFile: path.join(tmp, 'missing.json') }))).toThrow(
      /missing\.json/
    )
    expect(() => devinAdapter.prepare(run({ adapter: 'devin' }))).toThrow(/configFile/)
  })

  it('reports stdout without the login banner', () => {
    expect(devinAdapter.report('Logged in as a@example.com\nOrg: x\n\nFixed.\n', '')).toBe('Fixed.')
  })

  it("reports the export's last agent message, not stdout's run-together progress remarks", () => {
    const exportFile = path.join(tmp, 'export.json')
    fs.writeFileSync(
      exportFile,
      JSON.stringify({
        steps: [
          { source: 'user', message: 'Fix it.' },
          { source: 'agent', message: 'Fixing it.' },
          { source: 'agent', message: '## Report\n\nFixed the range.' }
        ]
      })
    )
    expect(devinAdapter.report('Fixing it.## Report\n\nFixed the range.', exportFile)).toBe(
      '## Report\n\nFixed the range.'
    )
  })
})

describe('trustWorkspace', () => {
  it('adds the directory once, keeps other fields, refuses a file it cannot parse', () => {
    const file = path.join(tmp, 'trusted_workspaces.json')
    fs.writeFileSync(file, JSON.stringify({ trusted_paths: ['/old'], other: 1 }))
    trustWorkspace(file, '/a')
    trustWorkspace(file, '/a')
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ trusted_paths: ['/old', '/a'], other: 1 })
    expect(fs.readdirSync(tmp)).toEqual(['trusted_workspaces.json'])
    fs.writeFileSync(file, '{ broken')
    expect(() => trustWorkspace(file, '/b')).toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('{ broken')
  })
})

describe('stripDevinBanner', () => {
  it('removes the banner and sandbox warning, ANSI codes and CRs', () => {
    const out = [
      'Logged in as alex@example.com',
      'Organization: Example',
      '',
      'Warning: --sandbox always uses the autonomous permission mode.',
      'Fixed the bug.',
      '',
      'Tests pass.'
    ].join('\n')
    expect(stripDevinBanner(out)).toBe('Fixed the bug.\n\nTests pass.')
    expect(stripDevinBanner('\u001b[1mDone\u001b[0m\r\n')).toBe('Done')
    expect(stripDevinBanner('Logged in as alex@example.com\nThe answer')).toBe('The answer')
  })
})

describe('codex adapter', () => {
  const endpoint = { api: 'openai' as const, baseUrl: 'http://studio.example:8080/v1', local: true }

  it('runs codex exec with a per-run CODEX_HOME holding the provider and MCP servers, brief on stdin', () => {
    const r = run(
      { adapter: 'codex', model: 'qwen3', endpoint: 'studio' },
      { endpoint: { ...endpoint, apiKey: 'sk-1' } }
    )
    const cmd = codexAdapter.prepare(r)
    const home = path.join(r.dir, 'codex')
    expect(cmd.args).toEqual(['exec', '--skip-git-repo-check', '--json', '-o', r.exportFile, '-C', '/w/repo', '-'])
    expect(cmd.stdinFile).toBe(r.briefFile)
    expect(cmd.env).toEqual({ PATH: '/usr/bin', HOME: '/h', CODEX_HOME: home })
    const toml = fs.readFileSync(path.join(home, 'config.toml'), 'utf8')
    expect(toml).toBe(
      [
        'model = "qwen3"',
        'model_provider = "sovereign"',
        'approval_policy = "never"',
        'sandbox_mode = "danger-full-access"',
        '',
        '[sandbox_workspace_write]',
        'network_access = true',
        '',
        '[model_providers.sovereign]',
        'name = "sovereign"',
        'base_url = "http://studio.example:8080/v1"',
        'wire_api = "responses"',
        `env_key = "${ENDPOINT_KEY_ENV}"`,
        '',
        '[mcp_servers.codegraph]',
        'command = "codegraph"',
        'args = ["serve", "--mcp"]',
        'env = {}',
        '',
        '[mcp_servers.code]',
        'command = "node"',
        'args = ["mcp.js", "--edit-roots", "/w/repo"]',
        'env = { "A" = "b" }',
        '',
        '[mcp_servers.sovereign]',
        'url = "http://localhost:5801/api/mcp/subagent"',
        ''
      ].join('\n')
    )
    // The key itself never goes into the file.
    expect(toml).not.toContain('sk-1')
  })

  it('uses its own workspace-write sandbox under sandbox harness, and leaves env_key out without a key', () => {
    const r = run({ adapter: 'codex', model: 'm', endpoint: 'studio', sandbox: 'harness' }, { endpoint, mcp: {} })
    codexAdapter.prepare(r)
    const toml = fs.readFileSync(path.join(r.dir, 'codex', 'config.toml'), 'utf8')
    expect(toml).toContain('sandbox_mode = "workspace-write"')
    expect(toml).not.toContain('env_key')
    expect(toml).not.toContain('mcp_servers')
  })

  it('needs an endpoint and a model; reports the last-message file', () => {
    expect(() => codexAdapter.prepare(run({ adapter: 'codex', model: 'm' }))).toThrow(/endpoint/)
    expect(() => codexAdapter.prepare(run({ adapter: 'codex' }, { endpoint }))).toThrow(/model/)
    const last = path.join(tmp, 'last.md')
    fs.writeFileSync(last, 'Fixed.\n')
    expect(codexAdapter.report('{"type":"x"}\n', last)).toBe('Fixed.')
    expect(codexAdapter.report('', path.join(tmp, 'none'))).toBe('')
  })

  it('writes TOML strings with escapes', () => {
    expect(tomlConfig([['a', 'say "hi"\\\n']], [])).toBe('a = "say \\"hi\\"\\\\\\n"\n')
  })
})

describe('opencode adapter', () => {
  const endpoint = { api: 'openai' as const, baseUrl: 'http://studio.example:8080/v1', local: true }

  it('runs opencode run with a per-run config: provider, model, MCP, permissions; data kept as the transcript', () => {
    const r = run(
      { adapter: 'opencode', model: 'qwen3', endpoint: 'studio' },
      { endpoint: { ...endpoint, apiKey: 'sk-1' } }
    )
    fs.writeFileSync(r.briefFile, 'BRIEF')
    const cmd = opencodeAdapter.prepare(r)
    const file = path.join(r.dir, 'opencode.json')
    expect(cmd.args).toEqual(['run', '--format', 'json', '-m', 'sovereign/qwen3', '--dir', '/w/repo', 'BRIEF'])
    expect(cmd.env).toEqual({
      PATH: '/usr/bin',
      HOME: '/h',
      OPENCODE_CONFIG: file,
      XDG_CONFIG_HOME: path.join(r.dir, 'xdg-config'),
      XDG_STATE_HOME: path.join(r.dir, 'xdg-state'),
      XDG_DATA_HOME: path.join(r.keepDir, 'opencode-data')
    })
    const config = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(config).toEqual({
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      share: 'disabled',
      model: 'sovereign/qwen3',
      provider: {
        sovereign: {
          npm: '@ai-sdk/openai-compatible',
          name: 'sovereign',
          options: { baseURL: 'http://studio.example:8080/v1', apiKey: `{env:${ENDPOINT_KEY_ENV}}` },
          models: { qwen3: { name: 'qwen3' } }
        }
      },
      mcp: {
        codegraph: { type: 'local', command: ['codegraph', 'serve', '--mcp'], environment: {}, enabled: true },
        code: {
          type: 'local',
          command: ['node', 'mcp.js', '--edit-roots', '/w/repo'],
          environment: { A: 'b' },
          enabled: true
        },
        sovereign: { type: 'remote', url: 'http://localhost:5801/api/mcp/subagent', enabled: true, oauth: false }
      },
      permission: {
        edit: 'allow',
        webfetch: 'allow',
        bash: {
          '*': 'allow',
          'git commit*': 'deny',
          'git push*': 'deny',
          'git remote*': 'deny',
          'git checkout -b*': 'deny',
          'git switch*': 'deny'
        }
      }
    })
    expect(JSON.stringify(config)).not.toContain('sk-1')
  })

  it('takes the anthropic SDK for an anthropic endpoint, a placeholder key without one, and needs an endpoint', () => {
    const r = run(
      { adapter: 'opencode', model: 'claude-x', endpoint: 'c' },
      { endpoint: { api: 'anthropic', baseUrl: 'https://llm.example/v1', local: false } }
    )
    fs.writeFileSync(r.briefFile, 'B')
    opencodeAdapter.prepare(r)
    const provider = JSON.parse(fs.readFileSync(path.join(r.dir, 'opencode.json'), 'utf8')).provider.sovereign
    expect(provider.npm).toBe('@ai-sdk/anthropic')
    expect(provider.options.apiKey).toBe('none')
    expect(() => opencodeAdapter.prepare(run({ adapter: 'opencode', model: 'm' }))).toThrow(/endpoint/)
  })

  it("takes Google's own SDK for the Gemini API (thought signatures survive) and xAI's for Grok, with a conversation id", () => {
    const gemini = {
      api: 'openai' as const,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      local: false
    }
    const r = run(
      { adapter: 'opencode', model: 'gemini-4-neon', endpoint: 'gemini' },
      { endpoint: { ...gemini, apiKey: 'k' } }
    )
    fs.writeFileSync(r.briefFile, 'B')
    opencodeAdapter.prepare(r)
    const g = JSON.parse(fs.readFileSync(path.join(r.dir, 'opencode.json'), 'utf8')).provider.sovereign
    expect(g).toEqual({
      npm: '@ai-sdk/google',
      name: 'sovereign',
      options: { baseURL: 'https://generativelanguage.googleapis.com/v1beta', apiKey: `{env:${ENDPOINT_KEY_ENV}}` },
      models: { 'gemini-4-neon': { name: 'gemini-4-neon' } }
    })
    const xai = { api: 'openai' as const, baseUrl: 'https://api.grok.com/v1', local: false }
    const x = (n: string) => {
      const rx = run({ adapter: 'opencode', model: 'grok-4.7', endpoint: 'xai' }, { endpoint: { ...xai, apiKey: 'k' } })
      fs.writeFileSync(rx.briefFile, n)
      opencodeAdapter.prepare(rx)
      return JSON.parse(fs.readFileSync(path.join(rx.dir, 'opencode.json'), 'utf8')).provider.sovereign
    }
    const one = x('a')
    expect(one.npm).toBe('@ai-sdk/xai')
    expect(one.options).toMatchObject({ baseURL: 'https://api.grok.com/v1', apiKey: `{env:${ENDPOINT_KEY_ENV}}` })
    expect(one.options.headers['x-grok-conv-id']).toMatch(/^[0-9a-f-]{36}$/)
    // One id per process: a new run gets its own.
    expect(x('b').options.headers['x-grok-conv-id']).not.toBe(one.options.headers['x-grok-conv-id'])
  })

  it('reports the text parts of the last assistant message from the JSON events', () => {
    const events = [
      { type: 'step_start', part: { messageID: 'm1' } },
      { type: 'text', part: { type: 'text', messageID: 'm1', text: 'Looking.' } },
      { type: 'tool_use', part: { type: 'tool', messageID: 'm1' } },
      { type: 'text', part: { type: 'text', messageID: 'm2', text: 'Fixed the bug.' } },
      { type: 'text', part: { type: 'text', messageID: 'm2', text: 'Tests pass.' } }
    ]
    const stdout = events.map((e) => JSON.stringify(e)).join('\n') + '\nnot json\n'
    expect(opencodeReport(stdout)).toBe('Fixed the bug.\n\nTests pass.')
    expect(opencodeReport('plain text answer\n')).toBe('plain text answer')
  })

  it('reports error events, which --format json writes to stdout instead of stderr', () => {
    const stdout = [
      { type: 'step_start', part: { type: 'step-start', messageID: 'm1' } },
      { type: 'error', error: { name: 'APIError', data: { message: 'context size exceeded' } } },
      { type: 'error', error: { name: 'UnknownError' } }
    ]
      .map((e) => JSON.stringify(e))
      .join('\n')
    expect(opencodeReport(stdout)).toBe('OpenCode error: context size exceeded\n\nOpenCode error: UnknownError')
  })
})

describe('pi adapter', () => {
  const endpoint = { api: 'openai' as const, baseUrl: 'http://studio.example:8080/v1', local: true }

  it('runs pi in print mode with a per-run agent dir holding the provider', () => {
    const r = run(
      { adapter: 'pi', model: 'qwen3', endpoint: 'studio', extraArgs: ['--thinking', 'off'] },
      { endpoint: { ...endpoint, apiKey: 'sk-1' } }
    )
    const cmd = piAdapter.prepare(r)
    const agentDir = path.join(r.dir, 'pi')
    expect(cmd.args).toEqual([
      '-p',
      '--provider',
      'sovereign',
      '--model',
      'qwen3',
      '--session-dir',
      path.join(r.keepDir, 'sessions'),
      '--no-context-files',
      '--thinking',
      'off',
      `@${r.briefFile}`,
      'Carry out the task in the brief above.'
    ])
    expect(cmd.env).toEqual({
      PATH: '/usr/bin',
      HOME: '/h',
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: '1',
      PI_TELEMETRY: '0'
    })
    expect(JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8'))).toEqual({
      providers: {
        sovereign: {
          baseUrl: 'http://studio.example:8080/v1',
          api: 'openai-completions',
          apiKey: ENDPOINT_KEY_ENV,
          compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
          models: [{ id: 'qwen3' }]
        }
      }
    })
    expect(piAdapter.mcp).toBe(false)
  })

  it("speaks Google's own API to the Gemini API (thought signatures survive), and xAI's dialect with a conversation id", () => {
    const gemini = {
      api: 'openai' as const,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      local: false
    }
    piAdapter.prepare(
      run({ adapter: 'pi', model: 'gemini-4-neon', endpoint: 'gemini' }, { endpoint: { ...gemini, apiKey: 'k' } })
    )
    const provider = () =>
      JSON.parse(fs.readFileSync(path.join(tmp, 'run', 'pi', 'models.json'), 'utf8')).providers.sovereign
    expect(provider()).toEqual({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      api: 'google-generative-ai',
      apiKey: ENDPOINT_KEY_ENV,
      models: [{ id: 'gemini-4-neon' }]
    })
    const xai = { api: 'openai' as const, baseUrl: 'https://api.x.ai/v1', local: false }
    piAdapter.prepare(run({ adapter: 'pi', model: 'grok-4.7', endpoint: 'xai' }, { endpoint: { ...xai, apiKey: 'k' } }))
    const x = provider()
    expect(x).toMatchObject({
      baseUrl: 'https://api.x.ai/v1',
      api: 'openai-completions',
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false }
    })
    expect(x.headers['x-grok-conv-id']).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('speaks anthropic-messages to an anthropic endpoint, needs an endpoint, reports stdout', () => {
    const r = run(
      { adapter: 'pi', model: 'm', endpoint: 'c' },
      { endpoint: { api: 'anthropic', baseUrl: 'https://llm.example', local: false } }
    )
    piAdapter.prepare(r)
    const provider = JSON.parse(fs.readFileSync(path.join(r.dir, 'pi', 'models.json'), 'utf8')).providers.sovereign
    expect(provider.api).toBe('anthropic-messages')
    expect(provider.apiKey).toBe('none')
    expect(() => piAdapter.prepare(run({ adapter: 'pi', model: 'm' }))).toThrow(/endpoint/)
    expect(piAdapter.report('\u001b[1mFixed.\u001b[0m\n', '')).toBe('Fixed.')
  })
})

describe('devinAdapter.rulesFile', () => {
  it('is the user-level AGENTS.md under the XDG_CONFIG_HOME the adapter sets (<run dir>/config)', () => {
    expect(devinAdapter.rulesFile).toBe('config/devin/AGENTS.md')
  })
})

describe('grok adapter', () => {
  const xai = { api: 'openai' as const, baseUrl: 'https://api.grok.com/v1', local: false }

  it('runs `grok agent stdio` over ACP on the grok login: model flag, auto-approve, MCP in session/new', () => {
    const r = run({ adapter: 'grok', model: 'grok-4.7', extraArgs: ['--reasoning-effort', 'high'] })
    fs.writeFileSync(r.briefFile, 'BRIEF')
    const cmd = grokAdapter.prepare(r)
    expect(cmd.command).toBe('/opt/bin/x')
    expect(cmd.args).toEqual([
      'agent',
      '-m',
      'grok-4.7',
      '--always-approve',
      '--no-leader',
      '--reasoning-effort',
      'high',
      'stdio'
    ])
    expect(cmd.env).toEqual({ PATH: '/usr/bin', HOME: '/h' })
    expect(cmd.acp).toEqual({
      prompt: 'BRIEF',
      mcpServers: acpMcpServers(MCP),
      loginHint: expect.stringMatching(/grok login/)
    })
    // No model: the CLI's default.
    expect(grokAdapter.prepare(run({ adapter: 'grok' })).args).toEqual([
      'agent',
      '--always-approve',
      '--no-leader',
      'stdio'
    ])
    expect(grokAdapter.route).toMatchObject({ vendors: ['xai'], logins: ['grok'], credentials: ['login', 'apiKey'] })
    expect(grokAdapter.remote).toBe(true)
    expect(grokAdapter.writable).toEqual(['.grok'])
  })

  it('on the xAI provider, hands the key to the CLI in XAI_API_KEY and authenticates with it', () => {
    const r = run({ adapter: 'grok', model: 'grok-4.6' }, { endpoint: { ...xai, apiKey: 'sk-1' } })
    fs.writeFileSync(r.briefFile, 'B')
    const cmd = grokAdapter.prepare(r)
    expect(cmd.env.XAI_API_KEY).toBe('sk-1')
    expect(cmd.acp?.authMethod).toBe('xai.api_key')
    expect(cmd.args).not.toContain('sk-1')
    // An endpoint with no key leaves the login to the CLI.
    const bare = grokAdapter.prepare(run({ adapter: 'grok' }, { endpoint: xai }))
    expect(bare.env.XAI_API_KEY).toBeUndefined()
    expect(bare.acp?.authMethod).toBeUndefined()
  })

  it('carries a thread: no prompt, the thread rules before the first message', () => {
    const cmd = grokAdapter.prepare(
      run({ adapter: 'grok', model: 'grok-4.7' }, { thread: { rules: 'Answer in the message.' } })
    )
    expect(cmd.acp).toMatchObject({ prompt: '', preamble: 'Answer in the message.' })
    expect(cmd.args[cmd.args.length - 1]).toBe('stdio')
  })
})

describe('antigravity adapter', () => {
  const gemini = {
    api: 'openai' as const,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    local: false
  }

  it('runs `agy acp` on the Google sign-in: the model as an ACP config option, MCP in session/new', () => {
    const r = run({ adapter: 'antigravity', model: 'gemini-4-neon', extraArgs: ['--sandbox'] })
    fs.writeFileSync(r.briefFile, 'BRIEF')
    const cmd = antigravityAdapter.prepare(r)
    expect(cmd.args).toEqual(['acp', '--dangerously-skip-permissions', '--disable-telemetry', '--sandbox'])
    expect(cmd.env).toEqual({ PATH: '/usr/bin', HOME: '/h' })
    expect(cmd.acp).toEqual({
      prompt: 'BRIEF',
      mcpServers: acpMcpServers(MCP),
      config: { model: 'gemini-4-neon' },
      loginHint: expect.stringMatching(/agy login/)
    })
    expect(antigravityAdapter.prepare(run({ adapter: 'antigravity' })).acp?.config).toBeUndefined()
    expect(antigravityAdapter.route).toMatchObject({ vendors: ['google'], logins: ['antigravity'] })
    expect(antigravityAdapter.remote).toBe(true)
    expect(antigravityAdapter.writable).toEqual(['.gemini'])
  })

  it('on the Gemini API provider, hands the key to the CLI in GEMINI_API_KEY and authenticates with it', () => {
    const r = run({ adapter: 'antigravity', model: 'gemini-3.8-flash' }, { endpoint: { ...gemini, apiKey: 'k-1' } })
    fs.writeFileSync(r.briefFile, 'B')
    const cmd = antigravityAdapter.prepare(r)
    expect(cmd.env.GEMINI_API_KEY).toBe('k-1')
    expect(cmd.acp?.authMethod).toBe('gemini-api-key')
  })

  it('carries a thread with the thread rules before the first message', () => {
    const cmd = antigravityAdapter.prepare(run({ adapter: 'antigravity' }, { thread: { rules: 'R' } }))
    expect(cmd.acp).toMatchObject({ prompt: '', preamble: 'R' })
  })
})
