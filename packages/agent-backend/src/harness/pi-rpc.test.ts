// The ACP face of `pi --mode rpc`: scripted lines of the protocol (pi 0.73,
// docs/rpc.md) in, the commands it writes and the updates it hands on out.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { acpPrompt, type AcpConnection } from './acp.js'
import { createPiConnection } from './pi-rpc.js'

let tmp: string
let sent: any[]
let updates: any[]
let conn: AcpConnection

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-rpc-'))
  sent = []
  updates = []
  conn = createPiConnection({ model: 'qwen3', write: (line) => sent.push(JSON.parse(line)) })
  conn.onUpdate = (u) => updates.push(u)
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

const feed = (...events: object[]) => events.forEach((e) => conn.line(JSON.stringify(e)))
/** Pi's answer to the last command of this type. */
const reply = (command: string, data?: object, success = true, error?: string) => {
  const cmd = [...sent].reverse().find((c) => c.type === command)
  feed({ id: cmd.id, type: 'response', command, success, data, error })
}
const tick = () => new Promise((r) => setImmediate(r))
const assistant = (stopReason: string, errorMessage?: string) => ({
  role: 'assistant',
  content: [],
  stopReason,
  ...(errorMessage ? { errorMessage } : {})
})
const end = (stopReason = 'stop', errorMessage?: string) => ({
  type: 'agent_end',
  messages: [assistant(stopReason, errorMessage)]
})

/** Starts a prompt and accepts it, as pi does. */
function prompt() {
  const p = acpPrompt(conn, 's', 'hello')
  reply('prompt')
  return p
}

describe('createPiConnection', () => {
  it('names a new session by its session file', async () => {
    await expect(conn.request('initialize', {})).resolves.toMatchObject({
      agentCapabilities: { loadSession: true }
    })
    const made = conn.request('session/new', { cwd: '/w', mcpServers: [] })
    reply('get_state', { sessionFile: '/s/one.jsonl' })
    await expect(made).resolves.toEqual({ sessionId: '/s/one.jsonl' })
  })

  it('loads a session file and keeps the model the thread asks for', async () => {
    const file = path.join(tmp, 'one.jsonl')
    fs.writeFileSync(file, '{}\n')
    const loaded = conn.request('session/load', { sessionId: file })
    expect(sent[sent.length - 1]).toMatchObject({ type: 'switch_session', sessionPath: file })
    reply('switch_session', { cancelled: false })
    // A loaded session brings its own model back.
    expect(sent[sent.length - 1]).toMatchObject({ type: 'set_model', provider: 'sovereign', modelId: 'qwen3' })
    reply('set_model', {})
    await expect(loaded).resolves.toBeDefined()
  })

  it('fails a load of a session file that is gone, without asking pi (which would start an empty one)', async () => {
    await expect(conn.request('session/load', { sessionId: path.join(tmp, 'gone.jsonl') })).rejects.toMatchObject({
      message: expect.stringContaining('no such session')
    })
    expect(sent).toEqual([])
  })

  it('turns text, thinking and tool events into session updates, and ends with the agent', async () => {
    const p = prompt()
    expect(sent[0]).toMatchObject({ type: 'prompt', message: 'hello' })
    feed(
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hm' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } },
      { type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'ls' } },
      {
        type: 'tool_execution_end',
        toolCallId: 't1',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'a b' }] },
        isError: false
      },
      end()
    )
    reply('get_state', {})
    await expect(p.done).resolves.toEqual({ stopReason: 'end_turn' })
    expect(updates).toEqual([
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
      { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', rawInput: { command: 'ls' } },
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'a b' } }]
      }
    ])
  })

  it("keeps the turn open over pi's own retry", async () => {
    const p = prompt()
    let ended = false
    void p.done.then(() => (ended = true))
    feed(end('error', '503'), { type: 'auto_retry_start', attempt: 1 })
    reply('get_state', {})
    await tick()
    expect(ended).toBe(false)
    feed({ type: 'auto_retry_end', success: true, attempt: 1 }, end())
    reply('get_state', {})
    await expect(p.done).resolves.toEqual({ stopReason: 'end_turn' })
  })

  it('waits for the compaction pi runs after a turn, and the retry it may ask for', async () => {
    const p = prompt()
    let ended = false
    void p.done.then(() => (ended = true))
    feed(end('error', 'context overflow'), { type: 'compaction_start' })
    reply('get_state', {})
    feed({ type: 'compaction_end', willRetry: true })
    await tick()
    expect(ended).toBe(false)
    feed(end(), { type: 'compaction_start' })
    reply('get_state', {})
    feed({ type: 'compaction_end', willRetry: false })
    await expect(p.done).resolves.toEqual({ stopReason: 'end_turn' })
  })

  it("reports the model's error when the retries run out", async () => {
    const p = prompt()
    feed(end('error', 'connection refused'), { type: 'auto_retry_start' })
    reply('get_state', {})
    feed({ type: 'auto_retry_end', success: false, finalError: 'connection refused' })
    await expect(p.done).resolves.toEqual({ error: 'connection refused' })
  })

  it('fails a prompt pi refuses, and one whose process dies', async () => {
    const refused = acpPrompt(conn, 's', 'hello')
    reply('prompt', undefined, false, 'No API key')
    await expect(refused.done).resolves.toEqual({ error: 'No API key' })
    const dying = prompt()
    conn.failAll(new Error('the harness process exited'))
    await expect(dying.done).resolves.toEqual({ error: 'the harness process exited' })
  })

  it('aborts on cancel', async () => {
    const p = prompt()
    p.cancel()
    expect(sent[sent.length - 1]).toMatchObject({ type: 'abort' })
    feed(end('aborted'))
    reply('get_state', {})
    await expect(p.done).resolves.toEqual({ stopReason: 'cancelled' })
  })
})
