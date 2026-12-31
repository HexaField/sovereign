import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startAcpSession, type AcpEnd } from './acp.js'

// The error Devin's `session/prompt` returned to every run in one second when
// the account hit the provider's windowed rate limit (2026-11-08).
const RATE_LIMIT = {
  code: -32010,
  message:
    'Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. ' +
    'Your limit will reset in 13 seconds (at 23:12 UTC).',
  data: { 'cognition.ai/errorKind': 'unavailable', 'cognition.ai/retryable': true }
}

/** An ACP session against a scripted agent: drive it by feeding response lines. */
function fakeAgent() {
  const sent: any[] = []
  const waits: Array<{ seconds: number; attempt: number; message: string }> = []
  let end: AcpEnd | undefined
  const session = startAcpSession({
    write: (line) => sent.push(JSON.parse(line)),
    cwd: '/work',
    prompt: 'Fix it.',
    mcpServers: [],
    onUpdate: () => {},
    onEnd: (e) => {
      end = e
    },
    onWait: (w) => waits.push(w)
  })
  const answer = (id: number, m: object) => session.line(JSON.stringify({ jsonrpc: '2.0', id, ...m }))
  answer(1, { result: { protocolVersion: 1 } })
  answer(2, { result: { sessionId: 's1' } })
  return {
    session,
    waits,
    answer,
    end: () => end,
    prompts: () => sent.filter((m) => m.method === 'session/prompt')
  }
}

describe('startAcpSession', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('waits out a retryable session/prompt error, then re-prompts the same session', () => {
    const a = fakeAgent()
    a.answer(3, { error: RATE_LIMIT })
    expect(a.end()).toBeUndefined()
    expect(a.waits).toEqual([{ seconds: 18, attempt: 1, message: RATE_LIMIT.message }])
    vi.advanceTimersByTime(17_999)
    expect(a.prompts()).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(a.prompts()).toHaveLength(2)
    expect(a.prompts()[1].params).toEqual({
      sessionId: 's1',
      prompt: [{ type: 'text', text: 'Continue the task from where you stopped.' }]
    })
    a.answer(4, { result: { stopReason: 'end_turn' } })
    expect(a.end()).toEqual({ stopReason: 'end_turn' })
  })

  it('ends at once on a non-retryable prompt error, and on a retryable error to another request', () => {
    const a = fakeAgent()
    a.answer(3, { error: { code: -32603, message: 'Internal error' } })
    expect(a.end()).toEqual({ error: 'Internal error' })
    expect(a.prompts()).toHaveLength(1)

    const b = startAcpSession({
      write: () => {},
      cwd: '/work',
      prompt: 'x',
      mcpServers: [],
      onUpdate: () => {},
      onEnd: (e) => {
        end = e
      }
    })
    let end: AcpEnd | undefined
    b.line(JSON.stringify({ jsonrpc: '2.0', id: 1, error: RATE_LIMIT }))
    expect(end).toEqual({ error: RATE_LIMIT.message })
  })

  it('treats a rate-limit message as retryable without the flag, waiting 60 s with no stated reset', () => {
    const a = fakeAgent()
    a.answer(3, { error: { code: -32010, message: 'rate limit exceeded, try again later' } })
    expect(a.end()).toBeUndefined()
    expect(a.waits).toEqual([{ seconds: 60, attempt: 1, message: 'rate limit exceeded, try again later' }])
  })

  it('gives up after 10 waits in a row, ending with the error and the waits it ran', () => {
    const a = fakeAgent()
    a.answer(3, { error: RATE_LIMIT })
    for (let i = 0; i < 9; i++) {
      vi.advanceTimersByTime(20_000)
      a.answer(4 + i, { error: RATE_LIMIT })
    }
    expect(a.waits).toHaveLength(10)
    expect(a.end()).toBeUndefined()
    vi.advanceTimersByTime(20_000)
    expect(a.prompts()).toHaveLength(11)
    a.answer(13, { error: RATE_LIMIT })
    expect(a.end()).toEqual({ error: `${RATE_LIMIT.message} (still refused after 10 waits over 3 min)` })
    vi.advanceTimersByTime(120_000)
    expect(a.prompts()).toHaveLength(11)
  })

  it('cancel() during a wait ends the run cancelled and sends no further prompt', () => {
    const a = fakeAgent()
    a.answer(3, { error: RATE_LIMIT })
    expect(a.waits).toHaveLength(1)
    a.session.cancel()
    expect(a.end()).toEqual({ stopReason: 'cancelled' })
    vi.advanceTimersByTime(120_000)
    expect(a.prompts()).toHaveLength(1)
  })
})

describe('startAcpSession setup', () => {
  function start(extra: Partial<Parameters<typeof startAcpSession>[0]>) {
    const sent: any[] = []
    let end: AcpEnd | undefined
    const session = startAcpSession({
      write: (line) => sent.push(JSON.parse(line)),
      cwd: '/work',
      prompt: 'Fix it.',
      mcpServers: [],
      onUpdate: () => {},
      onEnd: (e) => {
        end = e
      },
      ...extra
    })
    const answer = (m: object) => session.line(JSON.stringify({ jsonrpc: '2.0', id: sent[sent.length - 1].id, ...m }))
    return { sent, answer, end: () => end }
  }

  it('authenticates with the method after initialize, then sets each config option on the new session', () => {
    const a = start({ authMethod: 'xai.api_key', config: { model: 'gemini-4-neon' } })
    a.answer({ result: { protocolVersion: 1, authMethods: [{ id: 'xai.api_key' }] } })
    expect(a.sent[1]).toMatchObject({ method: 'authenticate', params: { methodId: 'xai.api_key' } })
    a.answer({ result: {} })
    expect(a.sent[2]).toMatchObject({ method: 'session/new', params: { cwd: '/work', mcpServers: [] } })
    a.answer({ result: { sessionId: 's1' } })
    expect(a.sent[3]).toMatchObject({
      method: 'session/set_config_option',
      params: { sessionId: 's1', configId: 'model', value: 'gemini-4-neon' }
    })
    a.answer({ result: { configOptions: [] } })
    expect(a.sent[4]).toMatchObject({ method: 'session/prompt', params: { sessionId: 's1' } })
    a.answer({ result: { stopReason: 'end_turn' } })
    expect(a.end()).toEqual({ stopReason: 'end_turn' })
  })

  it('sends no authenticate without a method, and adds the login hint to a not-logged-in refusal', () => {
    const a = start({ loginHint: 'run `grok login`' })
    a.answer({ result: { protocolVersion: 1 } })
    expect(a.sent[1].method).toBe('session/new')
    // Grok Build 1.0.122 and Antigravity 1.6.7, with no login and no key.
    a.answer({ error: { code: -32000, message: 'Authentication required', data: 'no auth method id provided' } })
    expect(a.end()).toEqual({ error: 'Authentication required (not logged in: run `grok login`)' })

    const b = start({ loginHint: 'run `grok login`' })
    b.answer({ result: { protocolVersion: 1 } })
    b.answer({ error: { code: -32603, message: 'Internal error' } })
    expect(b.end()).toEqual({ error: 'Internal error' })
  })
})
