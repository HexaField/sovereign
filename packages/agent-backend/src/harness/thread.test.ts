// The ACP thread backend against a fake agent process (a small node script
// speaking ACP over stdio, like the runner tests' fake CLI). `fake-acp` logs
// every request to <cwd>/.acp-thread-log so the tests can assert the
// initialize / session/new|load / prompt / cancel lifecycle.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HarnessProfile, ModelEndpoint } from '@sovereign/config'
import type { AgentBackend } from '@sovereign/core'
import { acpMcpServers } from './acp.js'
import type { HarnessAdapter } from './adapter.js'
import { piAdapter } from './adapters/pi.js'
import { createHarnessSlots, type HarnessSlots } from './spawn.js'
import { createAcpThreadBackend, type AcpThreadBackendOptions } from './thread.js'
import { readHistoryLog } from '../history-log.js'
import { sessionMcpSpecs } from '../mcp/servers.js'

let tmp: string
let home: string
let bin: string
let work: string
let dataDir: string

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-thread-test-')))
  home = path.join(tmp, 'home')
  fs.mkdirSync(home, { recursive: true })
  bin = path.join(tmp, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'fake-acp'), FAKE_ACP, { mode: 0o755 })
  work = path.join(home, 'workspaces', 'acme', 'repo')
  fs.mkdirSync(work, { recursive: true })
  dataDir = path.join(tmp, 'data')
})

afterEach(async () => {
  for (const b of backends) await b.disconnect()
  backends = []
  fs.rmSync(tmp, { recursive: true, force: true })
})

// A fake `devin acp`: answers every prompt with a thought, a tool call, and a
// message. 'HANG' never answers; 'GATE' waits for <cwd>/.acp-go; 'RATELIMIT'
// returns a retryable error once, then answers the continuation.
// FAKE_ACP_LOAD=1 advertises loadSession; session/load is logged and fails
// when FAKE_ACP_LOADFAIL is set.
const FAKE_ACP = `#!${process.execPath}
const fs = require('fs')
const log = (m) => fs.appendFileSync('.acp-thread-log', JSON.stringify(m) + '\\n')
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const up = (update) => send({ method: 'session/update', params: { sessionId: SID, update } })
const say = (kind, text) => up({ sessionUpdate: kind, content: { type: 'text', text } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let SID = 's1'
let promptId
let brief = ''
let prompts = 0
let limited = false
async function answer() {
  log({ prompt: brief })
  prompts += 1
  if (brief === 'HANG') return
  if (brief === 'GATE') while (!fs.existsSync('.acp-go')) await sleep(20)
  if (brief === 'RATELIMIT' && !limited) {
    limited = true
    send({ id: promptId, error: { code: -32010, message: 'rate limit: reset in 1 seconds',
      data: { 'cognition.ai/retryable': true } } })
    return
  }
  say('agent_thought_chunk', 'thinking it over')
  up({ sessionUpdate: 'tool_call', toolCallId: 'c' + prompts, title: 'Run tests', kind: 'execute',
    status: 'pending', rawInput: { command: 'npm test' }, _meta: { 'cognition.ai/inferenceToolName': 'exec' } })
  up({ sessionUpdate: 'tool_call_update', toolCallId: 'c' + prompts, status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '1 passed' } }] })
  say('agent_message_chunk', 'answer ' + prompts + ' to: ' + brief.slice(0, 60))
  send({ id: promptId, result: { stopReason: 'end_turn' } })
}
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    log(process.env.FAKE_RULES !== undefined
      ? { initialize: true, rules: process.env.FAKE_RULES, deny: JSON.parse(process.env.FAKE_DENY) }
      : { initialize: true })
    send({ id: m.id, result: { protocolVersion: 1,
      agentCapabilities: { loadSession: !!process.env.FAKE_ACP_LOAD } } })
  } else if (m.method === 'authenticate') {
    log({ authenticate: m.params.methodId })
    send({ id: m.id, result: {} })
  } else if (m.method === 'session/set_config_option') {
    log({ config: [m.params.sessionId, m.params.configId, m.params.value] })
    send({ id: m.id, result: { configOptions: [] } })
  } else if (m.method === 'session/new') {
    log({ new: { cwd: m.params.cwd, mcpServers: m.params.mcpServers } })
    if (process.env.FAKE_ACP_NOAUTH) send({ id: m.id, error: { code: -32000, message: 'Authentication required' } })
    else send({ id: m.id, result: { sessionId: SID } })
  } else if (m.method === 'session/load') {
    log({ load: m.params.sessionId })
    if (process.env.FAKE_ACP_LOADFAIL) send({ id: m.id, error: { code: -32603, message: 'no such session' } })
    else send({ id: m.id, result: {} })
  } else if (m.method === 'session/prompt') {
    promptId = m.id
    brief = m.params.prompt[0].text
    answer()
  } else if (m.method === 'session/cancel') {
    log({ cancel: m.params.sessionId })
    if (promptId !== undefined) send({ id: promptId, result: { stopReason: 'cancelled' } })
  }
}).on('close', () => process.exit(0))
`

const acpAdapter: HarnessAdapter = {
  id: 'pi',
  bin: 'fake-acp',
  remote: false,
  mcp: true,
  ownSandbox: false,
  threadCapable: true,
  route: piAdapter.route,
  prepare(run) {
    return {
      command: run.bin,
      args: [],
      env: run.env,
      acp: { prompt: fs.readFileSync(run.briefFile, 'utf8'), mcpServers: acpMcpServers(run.mcp) }
    }
  },
  report: () => 'not used by an ACP thread'
}

/** An adapter whose CLI authenticates over ACP, takes its model as a config option and its rules as a preamble. */
const setupAdapter: HarnessAdapter = {
  ...acpAdapter,
  prepare(run) {
    const cmd = acpAdapter.prepare(run)
    return {
      ...cmd,
      acp: {
        ...cmd.acp!,
        authMethod: 'gemini-api-key',
        config: { model: 'gemini-4-neon' },
        preamble: 'THREAD RULES',
        loginHint: 'run `agy login`'
      }
    }
  }
}

/** The same adapter without threadCapable — a run-only harness. */
const runOnlyAdapter: HarnessAdapter = { ...acpAdapter, threadCapable: undefined }

/** An adapter that enforces a deny list; the fake logs the rules file and the deny list it got. */
const denyingAdapter: HarnessAdapter = {
  ...acpAdapter,
  toolDeny: true,
  rulesFile: 'rules.md',
  prepare(run) {
    const cmd = acpAdapter.prepare(run)
    return {
      ...cmd,
      env: {
        ...cmd.env,
        FAKE_RULES: fs.readFileSync(path.join(run.dir, 'rules.md'), 'utf8'),
        FAKE_DENY: JSON.stringify(run.deny ?? null)
      }
    }
  }
}

let profiles: Record<string, HarnessProfile>
let endpoints: Record<string, ModelEndpoint>
let slots: HarnessSlots
let backends: AgentBackend[] = []
let events: Array<{ name: string; data: any }>
let registryRecords: Array<Record<string, any>>

const until = (ok: () => boolean, timeout = 8000) =>
  new Promise<void>((resolve, reject) => {
    const t = setInterval(() => {
      if (ok()) {
        clearInterval(t)
        resolve()
      }
    }, 10)
    setTimeout(() => {
      clearInterval(t)
      reject(new Error('timed out'))
    }, timeout)
  })

function acpLog(cwd = work): any[] {
  const file = path.join(cwd, '.acp-thread-log')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
}

const prompts = () => acpLog().filter((e) => e.prompt !== undefined)
const inits = () => acpLog().filter((e) => e.initialize)

function make(opts: Partial<AcpThreadBackendOptions> = {}, profileOverrides: Partial<HarnessProfile> = {}) {
  profiles = {
    fake: {
      adapter: 'pi',
      bin: path.join(bin, 'fake-acp'),
      sandbox: 'none',
      allowedRoots: [home],
      ...profileOverrides
    },
    'fake-load': {
      adapter: 'pi',
      bin: path.join(bin, 'fake-acp'),
      sandbox: 'none',
      allowedRoots: [home],
      extraEnv: { FAKE_ACP_LOAD: '1' }
    },
    'fake-loadfail': {
      adapter: 'pi',
      bin: path.join(bin, 'fake-acp'),
      sandbox: 'none',
      allowedRoots: [home],
      extraEnv: { FAKE_ACP_LOAD: '1', FAKE_ACP_LOADFAIL: '1' }
    },
    'fake-runonly': { adapter: 'codex', bin: path.join(bin, 'fake-acp'), sandbox: 'none', allowedRoots: [home] },
    'fake-setup': {
      adapter: 'setup' as HarnessProfile['adapter'],
      bin: path.join(bin, 'fake-acp'),
      sandbox: 'none',
      allowedRoots: [home],
      extraEnv: { FAKE_ACP_LOAD: '1' }
    },
    'fake-noauth': {
      adapter: 'setup' as HarnessProfile['adapter'],
      bin: path.join(bin, 'fake-acp'),
      sandbox: 'none',
      allowedRoots: [home],
      extraEnv: { FAKE_ACP_NOAUTH: '1' }
    },
    'fake-denying': {
      adapter: 'denying' as HarnessProfile['adapter'],
      bin: path.join(bin, 'fake-acp'),
      sandbox: 'none',
      allowedRoots: [home],
      maxConcurrent: 4,
      extraEnv: { FAKE_ACP_LOAD: '1' }
    }
  }
  endpoints = {}
  slots = opts.slots ?? createHarnessSlots()
  events = []
  registryRecords = []
  const backend = createAcpThreadBackend({
    dataDir,
    home,
    profiles: () => profiles,
    endpoints: () => endpoints,
    secret: () => undefined,
    mcpServers: (_role, { cwd }) => ({
      code: { type: 'stdio', command: 'node', args: ['--edit-roots', cwd], env: {} }
    }),
    defaultCwd: () => work,
    registry: {
      upsertSession: (r) => registryRecords.push({ ...r }),
      lookupSession: (key) => [...registryRecords].reverse().find((r) => r.sessionKey === key) ?? null
    },
    slots,
    adapters: { pi: acpAdapter, codex: runOnlyAdapter, denying: denyingAdapter, setup: setupAdapter },
    // A rate-limit wait resumes almost at once in tests (the seconds are still reported).
    scheduleWait: (_seconds, resume) => {
      const t = setTimeout(resume, 10)
      return () => clearTimeout(t)
    },
    ...opts
  })
  backends.push(backend)
  for (const name of ['session.info', 'chat.status', 'chat.stream', 'chat.work', 'chat.turn', 'chat.error'] as const)
    backend.on(name, (d: any) => events.push({ name, data: d }))
  return backend
}

const eventsOf = (key: string, name: string) => events.filter((e) => e.name === name && e.data.sessionKey === key)
const live = (key: string) =>
  events
    .filter((e) => e.data.sessionKey === key && (e.name === 'chat.stream' || e.name === 'chat.work'))
    .map((e) =>
      e.name === 'chat.stream'
        ? ['text', e.data.text]
        : [e.data.work.type, e.data.work.name ?? null, e.data.work.input ?? e.data.work.output]
    )

describe('AcpBackend', () => {
  it('reuses one process and one ACP session across two messages, streaming chat events in order', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'first')
    await until(() => prompts().length === 1 && eventsOf(key, 'chat.status').some((e) => e.data.status === 'idle'))
    await b.sendMessage(key, 'second')
    await until(
      () => prompts().length === 2 && eventsOf(key, 'chat.status').filter((e) => e.data.status === 'idle').length === 2
    )

    expect(inits()).toHaveLength(1)
    expect(acpLog().filter((e) => e.new)).toHaveLength(1)
    expect(acpLog().filter((e) => e.load)).toHaveLength(0)
    expect(prompts().map((p) => p.prompt)).toEqual(['first', 'second'])

    const status = eventsOf(key, 'chat.status').map((e) => e.data.status)
    expect(status).toEqual(['working', 'idle', 'working', 'idle'])
    const first = live(key).slice(0, 4)
    expect(first).toEqual([
      ['thinking', null, 'thinking it over'],
      ['tool_call', 'exec', '{"command":"npm test"}'],
      ['tool_result', null, '1 passed'],
      ['text', 'answer 1 to: first']
    ])
    expect(eventsOf(key, 'chat.turn').map((e) => e.data.turn.content)).toEqual([
      'answer 1 to: first',
      'answer 2 to: second'
    ])
    // The ACP session id is the registry's backendSessionId.
    expect([...registryRecords].reverse().find((r) => r.sessionKey === key)).toMatchObject({
      backendKind: 'acp',
      backendSessionId: 's1'
    })
    const meta = await b.getSessionMeta(key)
    expect(meta).toMatchObject({ backendKind: 'acp', backendSessionId: 's1', model: null })
  })

  it('authenticates, sets the config on new and loaded sessions, and puts the preamble before the first prompt only', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake-setup', cwd: work })
    await b.sendMessage(key, 'first')
    await until(() => eventsOf(key, 'chat.status').some((e) => e.data.status === 'idle'))
    await b.sendMessage(key, 'second')
    await until(() => eventsOf(key, 'chat.status').filter((e) => e.data.status === 'idle').length === 2)
    expect(acpLog().filter((e) => !e.initialize)).toEqual([
      { authenticate: 'gemini-api-key' },
      { new: { cwd: work, mcpServers: expect.any(Array) } },
      { config: ['s1', 'model', 'gemini-4-neon'] },
      { prompt: 'THREAD RULES\n\nfirst' },
      { prompt: 'second' }
    ])

    // A new process loads the stored session: the config again, no second preamble.
    await b.disconnect()
    fs.rmSync(path.join(work, '.acp-thread-log'))
    const again = make()
    await again.sendMessage(key, 'third')
    await until(() => prompts().length === 1)
    expect(acpLog().filter((e) => !e.initialize)).toEqual([
      { authenticate: 'gemini-api-key' },
      { load: 's1' },
      { config: ['s1', 'model', 'gemini-4-neon'] },
      { prompt: 'third' }
    ])
  })

  it('surfaces a not-logged-in refusal with the login hint', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake-noauth', cwd: work })
    await b.sendMessage(key, 'hi')
    await until(() => eventsOf(key, 'chat.error').length === 1)
    expect(eventsOf(key, 'chat.error')[0].data.error).toBe('Authentication required (not logged in: run `agy login`)')
  })

  it('never runs a thread with a tool profile (a call): no process, no prompt', async () => {
    let profile: string | undefined = 'call'
    const b = make({ toolProfileOf: () => profile })
    await expect(b.createSession('call', { threadKey: 'th-1', harness: 'fake', cwd: work })).rejects.toThrow(
      /call thread cannot run on the "acp" backend/
    )
    // A thread whose harness profile changed under it after the session was made.
    profile = undefined
    const key = await b.createSession('chat', { threadKey: 'th-2', harness: 'fake', cwd: work })
    profile = 'call'
    await expect(b.sendMessage(key, 'hi')).rejects.toThrow(/call thread/)
    expect(acpLog()).toEqual([])
  })

  it('appends the user turn and finished assistant turns to the history log', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'first')
    await until(() => eventsOf(key, 'chat.status').some((e) => e.data.status === 'idle'))
    const messages = readHistoryLog(dataDir, key)
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'toolResult', 'assistant'])
    const history = await b.getFullHistory(key)
    expect(history.map((t) => [t.role, t.content])).toEqual([
      ['user', 'first'],
      ['assistant', 'answer 1 to: first']
    ])
    expect(history[1].thinkingBlocks).toEqual(['thinking it over'])
    expect(history[1].workItems.map((w) => [w.type, w.name ?? w.output])).toEqual([
      ['thinking', 'thinking it over'],
      ['tool_call', 'exec'],
      ['tool_result', 'exec']
    ])
    expect(history[1].workItems[2].output).toBe('1 passed')
  })

  it('queues a message sent during a prompt and answers it FIFO', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'GATE')
    await until(() => prompts().length === 1)
    await b.sendMessage(key, 'second')
    // The second message waits while the first prompt runs.
    await new Promise((r) => setTimeout(r, 100))
    expect(prompts()).toHaveLength(1)
    fs.writeFileSync(path.join(work, '.acp-go'), '')
    await until(
      () => prompts().length === 2 && eventsOf(key, 'chat.status').filter((e) => e.data.status === 'idle').length === 2
    )
    expect(prompts().map((p) => p.prompt)).toEqual(['GATE', 'second'])
    expect(eventsOf(key, 'chat.turn').map((e) => e.data.turn.content)).toEqual([
      'answer 1 to: GATE',
      'answer 2 to: second'
    ])
  })

  it('abort sends session/cancel', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'HANG')
    await until(() => prompts().length === 1)
    await b.abort(key)
    await until(() => acpLog().some((e) => e.cancel === 's1'))
    await until(() => eventsOf(key, 'chat.status').some((e) => e.data.status === 'idle'))
  })

  it('waits out a retryable rate-limit error and continues the same session', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'RATELIMIT')
    await until(() => prompts().length === 2)
    expect(prompts()[1].prompt).toBe('Continue the task from where you stopped.')
    expect(live(key).some(([t, v]) => t === 'text' && /Rate limited/.test(String(v)))).toBe(true)
    await until(() => eventsOf(key, 'chat.status').some((e) => e.data.status === 'idle'))
  })

  it('loads the stored session on the next message after a restart when the agent advertises loadSession', async () => {
    const first = make({}, {})
    const key = await first.createSession('chat', { threadKey: 'th-1', harness: 'fake-load', cwd: work })
    await first.sendMessage(key, 'first')
    await until(() => prompts().length === 1)
    await first.disconnect()

    const second = make()
    await second.sendMessage(key, 'second')
    await until(() => prompts().length === 2)
    const loads = acpLog().filter((e) => e.load)
    expect(loads).toEqual([{ load: 's1' }])
    expect(acpLog().filter((e) => e.new)).toHaveLength(1)
    expect(inits()).toHaveLength(2)
    expect(prompts().map((p) => p.prompt)).toEqual(['first', 'second'])
  })

  it('falls back to session/new plus a transcript preamble when loadSession is missing', async () => {
    const first = make()
    const key = await first.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await first.sendMessage(key, 'first')
    await until(() => prompts().length === 1)
    await first.disconnect()

    const second = make()
    await second.sendMessage(key, 'second')
    await until(() => prompts().length === 2)
    expect(acpLog().filter((e) => e.load)).toHaveLength(0)
    expect(acpLog().filter((e) => e.new)).toHaveLength(2)
    const second_ = prompts()[1].prompt
    expect(second_).toContain('earlier conversation')
    expect(second_).toContain('answer 1 to: first')
    expect(second_).toContain('User: first')
    expect(second_.endsWith('second')).toBe(true)
  })

  it('falls back the same way when session/load fails', async () => {
    const first = make()
    const key = await first.createSession('chat', { threadKey: 'th-1', harness: 'fake-loadfail', cwd: work })
    await first.sendMessage(key, 'first')
    await until(() => prompts().length === 1)
    await first.disconnect()

    const second = make()
    await second.sendMessage(key, 'second')
    await until(() => prompts().length === 2)
    expect(acpLog().filter((e) => e.load)).toEqual([{ load: 's1' }])
    expect(acpLog().filter((e) => e.new)).toHaveLength(2)
    expect(prompts()[1].prompt).toContain('earlier conversation')
  })

  it('resetSession: the next prompt runs in a new process and a new ACP session, with no preamble; history stays', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake-load', cwd: work })
    await b.sendMessage(key, 'GATE')
    await until(() => prompts().length === 1)
    // Asked mid-turn: the turn in progress finishes first.
    await b.resetSession!(key)
    await b.sendMessage(key, 'second')
    await new Promise((r) => setTimeout(r, 100))
    expect(inits()).toHaveLength(1)
    fs.writeFileSync(path.join(work, '.acp-go'), '')
    await until(
      () => prompts().length === 2 && eventsOf(key, 'chat.status').filter((e) => e.data.status === 'idle').length === 2
    )
    expect(inits()).toHaveLength(2)
    expect(acpLog().filter((e) => e.load)).toHaveLength(0)
    expect(acpLog().filter((e) => e.new)).toHaveLength(2)
    expect(prompts().map((p) => p.prompt)).toEqual(['GATE', 'second'])
    expect((await b.getFullHistory(key)).map((t) => t.content)).toEqual([
      'GATE',
      'answer 1 to: GATE',
      'second',
      'answer 1 to: second'
    ])

    // A reset asked before a restart still holds after it: no session/load of the old session.
    await b.resetSession!(key)
    await until(() => slots.running('fake-load') === 0)
    await b.disconnect()
    const again = make()
    await again.sendMessage(key, 'third')
    await until(() => prompts().length === 3)
    expect(acpLog().filter((e) => e.load)).toHaveLength(0)
    expect(prompts()[2].prompt).toBe('third')
  })

  it('threadShape: the thread gets only the shape MCP set, its rules and its deny list, and frees its slot after each turn', async () => {
    const shape = {
      rules: '# Forge rethink\nOnly the forge tools.',
      mcpServers: { forge: { type: 'http' as const, url: 'http://localhost:5801/api/mcp/forge?session=rt' } },
      deny: ['exec', 'edit', 'Write(**)'],
      releaseWhenIdle: true
    }
    const b = make({ threadShape: (key) => (key === 'rt' ? shape : undefined) })
    const key = await b.createSession('forge-rethink', { threadKey: 'rt', harness: 'fake-denying', cwd: work })
    await b.sendMessage(key, 'first')
    await until(() => eventsOf(key, 'chat.status').some((e) => e.data.status === 'idle'))
    expect(acpLog().filter((e) => e.new)).toEqual([
      {
        new: {
          cwd: work,
          mcpServers: [
            { type: 'http', name: 'forge', url: 'http://localhost:5801/api/mcp/forge?session=rt', headers: [] }
          ]
        }
      }
    ])
    expect(inits()).toEqual([{ initialize: true, rules: shape.rules + '\n', deny: shape.deny }])
    // The process is gone after the turn: no devin slot held for the idle window.
    await until(() => slots.running('fake-denying') === 0)
    await b.sendMessage(key, 'second')
    await until(() => prompts().length === 2)
    expect(inits()).toHaveLength(2)
    // Not a fresh session: the next message in the thread loads the same one.
    expect(acpLog().filter((e) => e.load)).toEqual([{ load: 's1' }])

    // Another thread on the same backend keeps the normal set and rules.
    const other = await b.createSession('chat', { threadKey: 'th-2', harness: 'fake-denying', cwd: work })
    await b.sendMessage(other, 'hello')
    await until(() => inits().length === 3)
    expect(inits()[2].deny).toBeNull()
    expect(inits()[2].rules).toContain('Running a Sovereign chat thread')
  })

  it('threadShape with a deny list refuses a harness that cannot enforce one', async () => {
    const b = make({ threadShape: () => ({ rules: 'r', mcpServers: {}, deny: ['exec'] }) })
    const key = await b.createSession('forge-rethink', { threadKey: 'rt', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'first')
    await until(() => eventsOf(key, 'chat.error').length > 0)
    expect(eventsOf(key, 'chat.error')[0].data.error).toMatch(/cannot enforce a tool deny list/)
    expect(prompts()).toHaveLength(0)
  })

  it('closes the process after the idle timeout and restarts it on the next message', async () => {
    const b = make({ idleMs: 120 })
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'first')
    await until(() => prompts().length === 1)
    // Past the idle window the process is gone: the next message starts a new
    // one (a second initialize), which goes through session/new again since
    // this fake advertises no loadSession.
    await new Promise((r) => setTimeout(r, 300))
    await b.sendMessage(key, 'second')
    await until(() => prompts().length === 2 && inits().length === 2)
    expect(acpLog().filter((e) => e.new)).toHaveLength(2)
  })

  it('queues the message when the profile is over maxConcurrent, with a Queued status line', async () => {
    const b = make({}, { maxConcurrent: 1 })
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    slots.acquire('fake')
    await b.sendMessage(key, 'first')
    await until(() => live(key).some(([t, v]) => t === 'text' && /Queued:/.test(String(v))))
    expect(prompts()).toHaveLength(0)
    slots.release('fake')
    await until(() => prompts().length === 1)
  })

  it('a freed slot starts one queued thread, not every thread waiting for it', async () => {
    const b = make({}, { maxConcurrent: 1 })
    const k1 = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    const k2 = await b.createSession('chat', { threadKey: 'th-2', harness: 'fake', cwd: work })
    slots.acquire('fake')
    await b.sendMessage(k1, 'first')
    await b.sendMessage(k2, 'second')
    await until(() => [k1, k2].every((k) => live(k).some(([t, v]) => t === 'text' && /Queued:/.test(String(v)))))
    slots.release('fake')
    await until(() => prompts().length >= 1)
    await new Promise((r) => setTimeout(r, 300))
    expect(prompts()).toHaveLength(1)
    expect(slots.running('fake')).toBe(1)
  })

  it('refuses a cwd outside allowedRoots or private at createSession and sendMessage', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await expect(b.sendMessage(key, 'x')).resolves.toBeUndefined()
    await expect(b.createSession('chat', { threadKey: 'th-2', harness: 'fake', cwd: '/etc' })).rejects.toThrow(
      /allowedRoots/
    )
    const priv = path.join(home, '.sovereign')
    fs.mkdirSync(priv, { recursive: true })
    await expect(b.createSession('chat', { threadKey: 'th-3', harness: 'fake', cwd: priv })).rejects.toThrow(/private/)
    // A session whose roots were tightened after it bound still refuses on send.
    profiles.fake = { ...profiles.fake, allowedRoots: [path.join(home, 'elsewhere')] }
    await expect(b.sendMessage(key, 'x')).rejects.toThrow(/allowedRoots/)
  })

  it('createSession refuses a non-ACP harness profile', async () => {
    const b = make()
    await expect(b.createSession('chat', { threadKey: 'th-1', harness: 'fake-runonly', cwd: work })).rejects.toThrow(
      /cannot run a thread/
    )
  })

  it('setSessionModel stores the model and restarts the process before the next prompt', async () => {
    const b = make()
    const key = await b.createSession('chat', {
      threadKey: 'th-1',
      harness: 'fake',
      cwd: work,
      model: { provider: 'pi', model: 'm1' }
    })
    await b.sendMessage(key, 'first')
    await until(() => prompts().length === 1)
    await b.setSessionModel(key, 'pi', 'm2')
    await b.sendMessage(key, 'second')
    await until(() => prompts().length === 2 && inits().length === 2)
    const meta = await b.getSessionMeta(key)
    expect(meta?.model).toBe('m2')
  })
})

describe('AcpBackend: the thread folder and endpoint', () => {
  /** The fake adapter, recording what each process was prepared with. */
  const recording = (seen: Array<{ cwd: string; endpoint?: string; rules?: string }>): HarnessAdapter => ({
    ...acpAdapter,
    prepare(run) {
      seen.push({ cwd: run.cwd, endpoint: run.endpoint?.baseUrl, rules: run.thread?.rules })
      return acpAdapter.prepare(run)
    }
  })
  const done = (key: string, n: number) =>
    until(() => eventsOf(key, 'chat.status').filter((e) => e.data.status === 'idle').length === n)

  it("talks to the thread route's endpoint, not the profile's, and gets the thread rules", async () => {
    const seen: Array<{ cwd: string; endpoint?: string; rules?: string }> = []
    let route: string | undefined = 'studio'
    const b = make({ adapters: { pi: recording(seen) }, threadEndpoint: () => route })
    endpoints = { studio: { api: 'openai', baseUrl: 'http://studio.example/v1', local: true } }
    profiles.fake = { ...profiles.fake!, endpoint: 'cloud' }
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'first')
    await done(key, 1)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.endpoint).toBe('http://studio.example/v1')
    expect(seen[0]!.rules).toContain('You are a chat thread')
  })

  it('gets the thread MCP set: Sovereign at /api/mcp?session=<thread key>, the code server narrowed to the cwd', async () => {
    const origin = 'http://127.0.0.1:5999'
    const b = make({
      mcpServers: (role, o) =>
        sessionMcpSpecs(role, {
          configured: { code: { type: 'stdio', command: 'node', args: ['code.js', '--edit-roots', '/orgs'] } },
          ...o,
          origin,
          claudeJsonPath: path.join(home, 'missing.json')
        })
    })
    endpoints = { studio: { api: 'openai', baseUrl: 'http://studio.example/v1', local: true } }
    profiles.fake = { ...profiles.fake!, endpoint: 'studio' }
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'first')
    await done(key, 1)
    const servers: Array<{ name: string; url?: string; args?: string[] }> = acpLog().find((e) => e.new).new.mcpServers
    expect(servers.find((s) => s.name === 'sovereign')?.url).toBe(
      `${origin}/api/mcp?session=${encodeURIComponent(key)}`
    )
    expect(servers.find((s) => s.name === 'code')?.args).toEqual(['code.js', '--edit-roots', fs.realpathSync(work)])
  })

  it('moves to a newly chosen folder: a new process there, a new session with the recent turns', async () => {
    const other = path.join(home, 'workspaces', 'acme', 'other')
    fs.mkdirSync(other, { recursive: true })
    let folder = work
    const b = make({ threadCwd: () => folder })
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake-load' })
    await b.sendMessage(key, 'first')
    await done(key, 1)
    folder = other
    await b.sendMessage(key, 'second')
    await done(key, 2)
    expect(acpLog(other).filter((e) => e.load)).toHaveLength(0)
    expect(
      acpLog(other)
        .filter((e) => e.new)
        .map((e) => e.new.cwd)
    ).toEqual([other])
    const sent = acpLog(other).find((e) => e.prompt !== undefined).prompt
    expect(sent).toContain('The earlier conversation')
    expect(sent).toContain('second')
    expect(slots.running('fake-load')).toBe(1)
  })

  it('never takes a thread folder the guard refuses', async () => {
    const b = make({ threadCwd: () => path.join(home, '.sovereign') })
    fs.mkdirSync(path.join(home, '.sovereign'))
    await expect(b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })).rejects.toThrow(
      /may not run in/
    )
  })

  it('ends the old process and frees its slot when the thread moves to another profile', async () => {
    const b = make()
    const key = await b.createSession('chat', { threadKey: 'th-1', harness: 'fake', cwd: work })
    await b.sendMessage(key, 'first')
    await done(key, 1)
    expect(slots.running('fake')).toBe(1)
    await b.createSession('chat', { threadKey: 'th-1', harness: 'fake-load', cwd: work })
    expect(slots.running('fake')).toBe(0)
  })
})
