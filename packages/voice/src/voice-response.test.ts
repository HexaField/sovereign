import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createVoiceResponse,
  cutText,
  DEFAULT_SUMMARY_SYSTEM,
  NOTIFY_MAX_CHARS,
  notificationSpeech
} from './voice-response.js'
import type { VoiceResponseDeps, LlmCompleter, VoiceResponseConfig, TtsStreamChunk } from './voice-response.js'
import type { EventBus, BusEvent } from '@sovereign/core'
import type { SpeakerHints } from '@sovereign/primitives'

// --- Helpers ---

function createMockBus(): EventBus {
  const handlers = new Map<string, Array<(e: BusEvent) => void>>()
  return {
    emit: vi.fn((event: BusEvent) => {
      for (const [pattern, fns] of handlers) {
        if (event.type === pattern || pattern === '*') {
          for (const fn of fns) fn(event)
        }
      }
    }),
    on: vi.fn((pattern: string, handler: (e: BusEvent) => void) => {
      if (!handlers.has(pattern)) handlers.set(pattern, [])
      handlers.get(pattern)!.push(handler)
      return () => {
        const arr = handlers.get(pattern)
        if (arr) {
          const idx = arr.indexOf(handler)
          if (idx >= 0) arr.splice(idx, 1)
        }
      }
    }),
    once: vi.fn(() => () => {}),
    replay: vi.fn(),
    history: vi.fn(() => [])
  } as unknown as EventBus
}

/** Drain the microtask queue across several macrotask ticks — enough for a
 *  job's chained awaits (getRecentTurns → LLM → TTS) to settle. */
async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Half of a surrogate pair without its other half: invalid UTF-16 that a JSON parser rejects. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

describe('cutText', () => {
  it('keeps the first max units, and drops a half emoji at the cut', () => {
    expect(cutText('abcdef', 3)).toBe('abc')
    expect(cutText('ab', 5)).toBe('ab')
    expect(cutText('ab📎cd', 3)).toBe('ab')
    expect(cutText('ab📎cd', 4)).toBe('ab📎')
  })
})

const tmpDirs: string[] = []
const running: Array<{ shutdown(): void }> = []

afterEach(() => {
  for (const vr of running.splice(0)) vr.shutdown()
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true })
    } catch {
      /* already gone */
    }
  }
  tmpDirs.length = 0
  vi.restoreAllMocks()
})

function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-test-'))
  tmpDirs.push(d)
  return d
}

const reply = (content: string) => ({ choices: [{ message: { content } }] })

const baseConfig: VoiceResponseConfig = {
  autoTts: true,
  ttsUrl: 'http://tts.local',
  ackDelayMs: 0,
  ackSystemPrompt: '',
  summarySystemPrompt: ''
}

function createDeps() {
  const bus = createMockBus()
  // Audio goes to one connection under the name, whose id comes back.
  const sendToDeviceName = vi.fn(
    (_name: string, msg: Record<string, unknown>, _hints?: SpeakerHints): string | undefined =>
      msg.audio ? 'conn-1' : undefined
  )
  const getDeviceName = vi.fn((_deviceId: string): string | undefined => undefined)
  // No activity known by default: override summaries fall back to the stored name.
  const getLastActiveDeviceName = vi.fn((): string | undefined => undefined)
  const isDeviceConnected = vi.fn((_name: string) => true)
  const pushFallback = vi.fn((_threadId: string, _text: string) => {})
  const synthesize = vi.fn(async (_text: string) => ({ audio: Buffer.from('fake-audio'), durationMs: 10 }))
  const complete = vi.fn<LlmCompleter['complete']>(async () => reply('Spoken text.'))
  const llm: LlmCompleter = { complete }
  const getRecentTurns = vi.fn(async () => [] as Array<{ role: string; content: string }>)
  const config = vi.fn((): VoiceResponseConfig => ({ ...baseConfig }))
  const dataDir = makeTmpDir()

  const deps: VoiceResponseDeps = {
    bus,
    synthesize,
    llm,
    getRecentTurns,
    sendToDeviceName,
    getDeviceName,
    getLastActiveDeviceName,
    isDeviceConnected,
    pushFallback,
    config,
    dataDir
  }
  return {
    deps,
    bus,
    sendToDeviceName,
    getDeviceName,
    getLastActiveDeviceName,
    isDeviceConnected,
    pushFallback,
    synthesize,
    complete,
    config,
    dataDir
  }
}

/** The module under test with no player: nothing reports a clip as played. */
function silent(deps: VoiceResponseDeps) {
  const vr = createVoiceResponse(deps)
  running.push(vr)
  return vr
}

/** The module under test with a player that reports every clip it gets as played. */
function listen(deps: VoiceResponseDeps) {
  const vr: ReturnType<typeof createVoiceResponse> = silent({
    ...deps,
    sendToDeviceName: (name, msg, hints) => {
      const speaker = deps.sendToDeviceName(name, msg, hints)
      if (msg.audio && speaker) {
        const { index } = msg.chunk as { index: number }
        queueMicrotask(() => vr.played(name, { utterance: msg.utterance as string, index, outcome: 'ended' }))
      }
      return speaker
    }
  })
  return vr
}

function emitMessageSent(bus: EventBus, payload: Record<string, unknown>): void {
  bus.emit({ type: 'chat.message.sent', timestamp: new Date().toISOString(), source: 'chat', payload })
}

function emitTurnCompleted(
  bus: EventBus,
  payload: Record<string, unknown>,
  timestamp = new Date().toISOString()
): void {
  bus.emit({ type: 'chat.turn.completed', timestamp, source: 'chat', payload })
}

/** The reply to a message the user sent, unless told otherwise. */
function assistantTurn(bus: EventBus, threadId: string, content: string, userCaused: boolean | undefined = true): void {
  emitTurnCompleted(bus, { threadId, turn: { role: 'assistant', content }, userCaused })
}

function emitTtsOverride(
  bus: EventBus,
  payload: { threadId: string; enabled: boolean; deviceName?: string | null }
): void {
  bus.emit({ type: 'voice.tts-override', timestamp: new Date().toISOString(), source: 'ws', payload })
}

function emitNotificationSent(bus: EventBus, payload: Record<string, unknown> = {}): void {
  bus.emit({
    type: 'notification.sent',
    timestamp: new Date().toISOString(),
    source: 'notifications',
    payload: { id: 'n1', title: 'Build finished', body: 'All checks pass.', ...payload }
  })
}

function speakOn(bus: EventBus, threadId: string, deviceName = 'Alex Phone'): void {
  emitTtsOverride(bus, { threadId, enabled: true, deviceName })
}

const eventsOf = (bus: EventBus, type: string): BusEvent[] =>
  (bus.emit as ReturnType<typeof vi.fn>).mock.calls.map(([e]: any) => e).filter((e: BusEvent) => e.type === type)

type Sent = ReturnType<typeof createDeps>['sendToDeviceName']
const sentOf = (send: Sent, type: string) => send.mock.calls.filter(([, msg]) => msg.type === type)
const audioOf = (send: Sent) => sentOf(send, 'voice.tts.audio')
const messagesOf = (send: Sent) => audioOf(send).map(([, msg]) => msg as any)

/** An LLM stream the test writes by hand. */
function manualStream() {
  const queue: string[] = []
  const signals: AbortSignal[] = []
  let done = false
  let wake: (() => void) | undefined
  const stream: NonNullable<LlmCompleter['stream']> = async function* (_messages, opts) {
    if (opts?.signal) signals.push(opts.signal)
    for (;;) {
      if (queue.length) {
        yield { choices: [{ delta: { content: queue.shift()! } }] }
        continue
      }
      if (done) return
      await new Promise<void>((resolve) => (wake = resolve))
    }
  }
  return {
    stream: vi.fn(stream),
    signals,
    push(text: string): void {
      queue.push(text)
      wake?.()
    },
    end(): void {
      done = true
      wake?.()
    }
  }
}

/** A streaming TTS stand-in: `chunks` chunks per request, the last one done. */
const ttsStream = (chunks = 1) =>
  vi.fn(async (text: string, onChunk: (c: TtsStreamChunk) => void, _options?: { signal?: AbortSignal }) => {
    for (let index = 0; index < chunks; index++) {
      onChunk({
        index,
        total: chunks,
        sentence: text,
        audio: Buffer.from(`${text}#${index}`),
        durationMs: 800,
        done: index === chunks - 1
      })
    }
  })

function fakeClock() {
  let now = 0
  let ids = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    clock: {
      setTimeout(fn: () => void, ms: number) {
        timers.set(++ids, { at: now + ms, fn })
        return ids
      },
      clearTimeout(handle: unknown) {
        timers.delete(handle as number)
      }
    },
    async advance(ms: number): Promise<void> {
      now += ms
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now && timers.delete(id)) timer.fn()
      }
      await flush()
    }
  }
}

// --- Tests ---

describe('voice response — device-name routing', () => {
  it('routes the acknowledgement to the live name the wsHandler knows', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockImplementation((deviceId) => (deviceId === 'dev-1' ? 'Alex Phone' : undefined))
    listen(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()

    expect(sentOf(sendToDeviceName, 'voice.ack.pending')[0]?.slice(0, 2)).toEqual([
      'Alex Phone',
      { type: 'voice.ack.pending', threadId: 't1', text: 'Spoken text.' }
    ])
    expect(audioOf(sendToDeviceName)[0]?.[0]).toBe('Alex Phone')
    expect(audioOf(sendToDeviceName)[0]?.[1]).toMatchObject({ kind: 'ack', threadId: 't1' })
  })

  it('falls back to origin.deviceName when the wsHandler carries no live name yet', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1', deviceName: 'Alex Phone' }
    })
    await flush()

    expect(audioOf(sendToDeviceName)[0]?.[0]).toBe('Alex Phone')
  })

  it('skips routing and logs a warning when no device name resolves from either source', async () => {
    const { deps, bus, sendToDeviceName, complete } = createDeps()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    listen(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no device name'))
  })

  it('ignores non-voice-originated messages entirely', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'a typed message', origin: { modality: 'text', deviceId: 'dev-1' } })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
  })

  // A page refresh mints a fresh deviceId, so the wsHandler forgets the old
  // deviceId → name mapping by the time the assistant turn completes. The
  // summary routes off the name captured when the voice message entered.
  it('routes the summary to the name captured at message time, surviving a mid-turn deviceId change', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockImplementation((deviceId) => (deviceId === 'dev-1' ? 'Alex Phone' : undefined))
    listen(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    sendToDeviceName.mockClear()
    getDeviceName.mockReturnValue(undefined)

    assistantTurn(bus, 't1', 'Done — lights on.')
    await flush()

    expect(sentOf(sendToDeviceName, 'voice.summary.pending')[0]?.[0]).toBe('Alex Phone')
    expect(audioOf(sendToDeviceName)[0]?.[0]).toBe('Alex Phone')
    expect(audioOf(sendToDeviceName)[0]?.[1]).toMatchObject({ kind: 'summary', threadId: 't1' })
  })

  it('clears the pending voice origin after the summary fires (one-shot per message)', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    listen(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    assistantTurn(bus, 't1', 'Done — lights on.')
    await flush()
    sendToDeviceName.mockClear()

    assistantTurn(bus, 't1', 'A follow-up turn.')
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
  })
})

// ── The speech pipeline ───────────────────────────────────────────

describe('voice response — streaming pipeline', () => {
  it('sends the contract message for every clip', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen({ ...deps, synthesizeStream: ttsStream(2) })

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Build succeeded.')
    await flush()

    const [first, second] = messagesOf(sendToDeviceName)
    expect(first).toEqual({
      type: 'voice.tts.audio',
      threadId: 't1',
      text: 'Spoken text.',
      audio: Buffer.from('Spoken text.#0').toString('base64'),
      kind: 'summary',
      utterance: expect.any(String),
      chunk: { index: 0, done: false },
      durationMs: 800
    })
    expect(second).toMatchObject({ utterance: first.utterance, chunk: { index: 1, done: true } })
  })

  it('speaks a reply as one TTS request once the LLM has written it', async () => {
    const { deps, bus, sendToDeviceName, synthesize } = createDeps()
    const llm = manualStream()
    const synthesizeStream = ttsStream()
    listen({ ...deps, llm: { ...deps.llm, stream: llm.stream }, synthesizeStream })

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'A long reply about the build.')
    await flush()
    llm.push('The build passed. Two warn')
    await flush()

    expect(synthesizeStream).not.toHaveBeenCalled()
    expect(messagesOf(sendToDeviceName)).toEqual([])
    expect(sentOf(sendToDeviceName, 'voice.summary.pending')).toHaveLength(0)

    llm.push('ings remain. ')
    await flush()
    llm.end()
    await flush()
    expect(synthesizeStream.mock.calls.map(([text]) => text)).toEqual(['The build passed. Two warnings remain.'])
    expect(sentOf(sendToDeviceName, 'voice.summary.pending')[0]?.[1]).toMatchObject({
      text: 'The build passed. Two warnings remain.'
    })
    expect(synthesize).not.toHaveBeenCalled()
  })

  it('synthesises an acknowledgement through the streaming TTS path', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName, synthesize } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    const synthesizeStream = ttsStream(3)
    listen({ ...deps, synthesizeStream })

    emitMessageSent(bus, { threadId: 't1', text: 'status', origin: { modality: 'voice', deviceId: 'dev-1' } })
    await flush()

    expect(synthesizeStream).toHaveBeenCalledTimes(1)
    expect(synthesize).not.toHaveBeenCalled()
    expect(messagesOf(sendToDeviceName).map((m) => [m.kind, m.chunk.index, m.chunk.done])).toEqual([
      ['ack', 0, false],
      ['ack', 1, false],
      ['ack', 2, true]
    ])
  })

  it('prompts the acknowledgement with the recent turns and the new message', async () => {
    const { deps, bus, getDeviceName, complete } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    ;(deps.getRecentTurns as ReturnType<typeof vi.fn>).mockResolvedValue([{ role: 'assistant', content: 'Ready.' }])
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'deploy it', origin: { modality: 'voice', deviceId: 'dev-1' } })
    await flush()

    const [messages] = complete.mock.calls[0]
    expect(messages[0].role).toBe('system')
    expect(messages[1].content).toContain('assistant: Ready.')
    expect(messages[1].content).toContain('New user message: "deploy it"')
  })

  it('cuts a long turn without splitting an emoji, so the prompt stays valid UTF-16', async () => {
    const { deps, bus, complete } = createDeps()
    // 199 letters, then 📎 (a surrogate pair): a cut at 200 code units would keep only its first half.
    ;(deps.getRecentTurns as ReturnType<typeof vi.fn>).mockResolvedValue([
      { role: 'user', content: `${'a'.repeat(199)}📎 photo.jpg` }
    ])
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'next', origin: voiceOrigin('Phone') })
    await flush()

    const [messages] = complete.mock.calls[0]
    expect(messages[1].content).not.toMatch(LONE_SURROGATE)
    expect(messages[1].content).toContain(`user: ${'a'.repeat(199)}\n`)
  })

  it('calls the LLM for a job only when it reaches the front', async () => {
    const { deps, bus, sendToDeviceName, complete } = createDeps()
    const vr = silent(deps)

    speakOn(bus, 't1')
    speakOn(bus, 't2')
    assistantTurn(bus, 't1', 'First reply here.')
    assistantTurn(bus, 't2', 'Second reply here.')
    await flush()
    expect(complete).toHaveBeenCalledTimes(1)

    const [first] = messagesOf(sendToDeviceName)
    vr.played('Alex Phone', { utterance: first.utterance, index: 0, outcome: 'ended' })
    await flush()
    expect(complete).toHaveBeenCalledTimes(2)
    expect(messagesOf(sendToDeviceName).map((m) => m.threadId)).toEqual(['t1', 't2'])
  })

  it('drops an acknowledgement the reply overtook', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'status', origin: { modality: 'voice', deviceId: 'dev-1' } })
    assistantTurn(bus, 't1', 'All services healthy.')
    await flush()

    expect(messagesOf(sendToDeviceName).map((m) => m.kind)).toEqual(['summary'])
    expect(sentOf(sendToDeviceName, 'voice.ack.pending')).toHaveLength(0)
  })

  it('skips the active job on stop and aborts its LLM stream and synthesis', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    const llm = manualStream()
    const ttsSignals: AbortSignal[] = []
    const synthesizeStream = vi.fn(
      (_text: string, _onChunk: (c: TtsStreamChunk) => void, options?: { signal?: AbortSignal }) => {
        ttsSignals.push(options!.signal!)
        return new Promise<void>(() => {})
      }
    )
    const vr = silent({ ...deps, llm: { ...deps.llm, stream: llm.stream }, synthesizeStream })

    speakOn(bus, 't1')
    speakOn(bus, 't2')
    assistantTurn(bus, 't1', 'First reply here.')
    assistantTurn(bus, 't2', 'Second reply here.')
    await flush()
    llm.push('One. Two.')
    llm.end()
    await flush()
    expect(llm.stream).toHaveBeenCalledTimes(1)
    expect(ttsSignals).toHaveLength(1)

    vr.stop('Alex Phone')
    await flush()

    expect(llm.signals[0].aborted).toBe(true)
    expect(ttsSignals[0].aborted).toBe(true)
    expect(llm.stream).toHaveBeenCalledTimes(2)
    expect(audioOf(sendToDeviceName).filter(([, msg]) => msg.threadId === 't1')).toEqual([])
  })

  it('drops a muted device’s jobs, takes no new ones, and plays no backlog on unmute', async () => {
    const { deps, bus, sendToDeviceName, complete, pushFallback } = createDeps()
    const vr = silent(deps)

    speakOn(bus, 't1')
    speakOn(bus, 't2')
    assistantTurn(bus, 't1', 'First reply here.')
    assistantTurn(bus, 't2', 'Second reply here.')
    await flush()
    vr.mute('Alex Phone', true)
    expect(vr.isMuted('Alex Phone')).toBe(true)
    assistantTurn(bus, 't1', 'Third reply here.')
    await flush()
    vr.mute('Alex Phone', false)
    await flush()

    expect(vr.isMuted('Alex Phone')).toBe(false)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(audioOf(sendToDeviceName)).toHaveLength(1)
    expect(pushFallback).not.toHaveBeenCalled()
  })

  it('keeps each device’s mute across restarts', () => {
    const { deps, dataDir } = createDeps()
    const first = silent(deps)
    first.mute('Alex Phone', true)
    first.mute('Alex Phone', true)
    first.mute('Mac', true)
    first.mute('Mac', false)
    first.shutdown()

    const file = path.join(dataDir, 'voice', 'device-mutes.json')
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ version: 1, data: ['Alex Phone'] })
    const second = silent(deps)
    expect([second.isMuted('Alex Phone'), second.isMuted('Mac')]).toEqual([true, false])
    expect(second.speak({ deviceName: 'Alex Phone', text: 'Anything.' })).toBeUndefined()
    expect(second.speak({ deviceName: 'Mac', text: 'Anything.' })).toEqual(expect.any(String))

    second.mute('Alex Phone', false)
    second.shutdown()
    expect(silent(deps).isMuted('Alex Phone')).toBe(false)
  })

  it('holds the report timeout while the device captures speech', async () => {
    const { deps, bus, complete } = createDeps()
    const time = fakeClock()
    const vr = silent({ ...deps, clock: time.clock })

    speakOn(bus, 't1')
    speakOn(bus, 't2')
    assistantTurn(bus, 't1', 'First reply here.')
    assistantTurn(bus, 't2', 'Second reply here.')
    await flush()

    vr.capture('Alex Phone', true)
    await time.advance(60_000)
    expect(complete).toHaveBeenCalledTimes(1)

    vr.capture('Alex Phone', false)
    await time.advance(5_010)
    expect(complete).toHaveBeenCalledTimes(2)
  })
})

// ── TTS override (cross-device sync) ─────────────────────────────────

describe('voice response — TTS override toggle', () => {
  it('emits voice.tts-override.state with enabled=true when toggled on', async () => {
    const { deps, bus } = createDeps()
    listen(deps)

    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })

    const states = eventsOf(bus, 'voice.tts-override.state')
    expect(states).toHaveLength(1)
    expect(states[0].payload).toMatchObject({ threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
  })

  it('emits voice.tts-override.state with enabled=false when toggled off', async () => {
    const { deps, bus } = createDeps()
    listen(deps)

    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    ;(bus.emit as ReturnType<typeof vi.fn>).mockClear()
    emitTtsOverride(bus, { threadId: 't1', enabled: false })

    const states = eventsOf(bus, 'voice.tts-override.state')
    expect(states).toHaveLength(1)
    expect(states[0].payload).toMatchObject({ threadId: 't1', enabled: false, deviceName: null })
  })

  it('routes TTS to the override device on assistant turn completion (non-voice origin)', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen(deps)

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Build succeeded.')
    await flush()

    expect(sentOf(sendToDeviceName, 'voice.summary.pending')[0]?.[0]).toBe('Alex Phone')
    expect(audioOf(sendToDeviceName)[0]?.[0]).toBe('Alex Phone')
  })

  it('re-toggling from a different device updates the target device', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen(deps)

    speakOn(bus, 't1', 'Alex Phone')
    speakOn(bus, 't1', 'Alex Desktop')
    assistantTurn(bus, 't1', 'All done.')
    await flush()

    expect(audioOf(sendToDeviceName)[0]?.[0]).toBe('Alex Desktop')
  })

  it('routes override summaries to the device the user was last active on', async () => {
    const { deps, bus, sendToDeviceName, getLastActiveDeviceName } = createDeps()
    const vr = listen(deps)

    speakOn(bus, 't1', 'Alex Phone')
    getLastActiveDeviceName.mockReturnValue('Alex Desktop')
    assistantTurn(bus, 't1', 'Build succeeded.')
    await flush()

    expect(sentOf(sendToDeviceName, 'voice.summary.pending')[0]?.[0]).toBe('Alex Desktop')
    expect(audioOf(sendToDeviceName)[0]?.[0]).toBe('Alex Desktop')
    expect(sendToDeviceName.mock.calls.some(([name]) => name === 'Alex Phone')).toBe(false)
    // The override still names the device that switched it on (the client's speaker icon reads it).
    expect(vr.getTtsOverride('t1')).toEqual({ enabled: true, deviceName: 'Alex Phone' })
  })

  // A background run (a cron, a subagent report, a restart) says
  // `userCaused: false`; a turn an agent delivered itself says nothing.
  it.each([
    ['a background run', false],
    ['a turn no run produced', undefined]
  ])('does not speak %s under the override', async (_name, userCaused) => {
    const { deps, bus, sendToDeviceName, complete } = createDeps()
    listen(deps)

    speakOn(bus, 't1')
    emitTurnCompleted(bus, {
      threadId: 't1',
      turn: { role: 'assistant', content: 'Nightly check passed.' },
      userCaused
    })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
  })

  it('speaks the reply to a spoken message without asking what caused the run', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'status please', origin: { modality: 'voice', deviceId: 'dev-1' } })
    await flush()
    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'All builds pass.' } })
    await flush()

    expect(messagesOf(sendToDeviceName).map((m) => m.kind)).toEqual(['ack', 'summary'])
  })

  it('fires TTS via override even when autoTts is false', async () => {
    const { deps, bus, sendToDeviceName, config } = createDeps()
    config.mockReturnValue({ ...baseConfig, autoTts: false })
    listen(deps)

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Build succeeded.')
    await flush()

    expect(audioOf(sendToDeviceName)[0]?.[0]).toBe('Alex Phone')
  })

  it('does not fire voice-origin TTS when autoTts is false', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName, config } = createDeps()
    config.mockReturnValue({ ...baseConfig, autoTts: false })
    getDeviceName.mockReturnValue('Alex Phone')
    listen(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
  })

  it('does not fire the summary after the override is toggled off', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen(deps)

    speakOn(bus, 't1')
    emitTtsOverride(bus, { threadId: 't1', enabled: false })
    assistantTurn(bus, 't1', 'Silent response.')
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
  })

  it('drops a thread’s queued jobs when its override is toggled off', async () => {
    const { deps, bus, sendToDeviceName, complete } = createDeps()
    const vr = silent(deps)

    speakOn(bus, 't1')
    speakOn(bus, 't2')
    assistantTurn(bus, 't1', 'First reply here.')
    assistantTurn(bus, 't2', 'Second reply here.')
    await flush()
    emitTtsOverride(bus, { threadId: 't2', enabled: false })
    const [first] = messagesOf(sendToDeviceName)
    vr.played('Alex Phone', { utterance: first.utterance, index: 0, outcome: 'ended' })
    await flush()

    expect(complete).toHaveBeenCalledTimes(1)
    expect(audioOf(sendToDeviceName)).toHaveLength(1)
    expect(eventsOf(bus, 'presence.reply.dropped').map((e: any) => e.payload.threadId)).toEqual(['t2'])
  })

  it('getTtsOverride returns current state for a thread', () => {
    const { deps, bus } = createDeps()
    const vr = listen(deps)

    expect(vr.getTtsOverride('t1')).toEqual({ enabled: false, deviceName: null })
    speakOn(bus, 't1')
    expect(vr.getTtsOverride('t1')).toEqual({ enabled: true, deviceName: 'Alex Phone' })
    emitTtsOverride(bus, { threadId: 't1', enabled: false })
    expect(vr.getTtsOverride('t1')).toEqual({ enabled: false, deviceName: null })
  })
})

// ── The simple conversation view ──────────────────────────────────

describe('voice response — simple conversation events', () => {
  it('announces a reply to come, then delivers its text as presence.reply', async () => {
    const { deps, bus } = createDeps()
    listen(deps)

    speakOn(bus, 't1')
    emitTurnCompleted(
      bus,
      { threadId: 't1', turn: { role: 'assistant', content: 'All services healthy.' }, userCaused: true },
      '2026-01-01T00:00:00.000Z'
    )

    const [pending] = eventsOf(bus, 'presence.reply.pending') as any[]
    expect(pending.payload).toEqual({
      threadId: 't1',
      replyId: expect.any(String),
      turnAt: '2026-01-01T00:00:00.000Z'
    })
    await flush()

    const replies = eventsOf(bus, 'presence.reply')
    expect(replies).toHaveLength(1)
    expect(replies[0].payload).toEqual({
      modality: 'voice',
      text: 'Spoken text.',
      threadId: 't1',
      replyId: pending.payload.replyId
    })
    expect(replies[0].source).toBe('voice-response')
    expect(eventsOf(bus, 'presence.reply.dropped')).toHaveLength(0)
  })

  const dropped = (bus: EventBus) => ({
    pending: eventsOf(bus, 'presence.reply.pending').map((e: any) => e.payload.replyId),
    dropped: eventsOf(bus, 'presence.reply.dropped').map((e: any) => e.payload.replyId),
    replies: eventsOf(bus, 'presence.reply').length
  })

  it('withdraws the announcement when the LLM answers SKIP', async () => {
    const { deps, bus, sendToDeviceName, complete } = createDeps()
    complete.mockResolvedValue(reply('SKIP'))
    listen(deps)

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Good to hear.')
    await flush()

    const seen = dropped(bus)
    expect(seen.pending).toHaveLength(1)
    expect(seen.dropped).toEqual(seen.pending)
    expect(seen.replies).toBe(0)
    expect(sendToDeviceName).not.toHaveBeenCalled()
  })

  it('withdraws the announcement when the job is stopped before the text is ready', async () => {
    const { deps, bus } = createDeps()
    const llm = manualStream()
    const vr = listen({ ...deps, llm: { ...deps.llm, stream: llm.stream } })

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'A long reply here.')
    await flush()
    vr.stop('Alex Phone')
    await flush()

    const seen = dropped(bus)
    expect(seen.dropped).toEqual(seen.pending)
    expect(seen.replies).toBe(0)
  })

  it('announces nothing for a muted device', async () => {
    const { deps, bus } = createDeps()
    const vr = listen(deps)

    vr.mute('Alex Phone', true)
    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'A reply here.')
    await flush()

    expect(dropped(bus)).toEqual({ pending: [], dropped: [], replies: 0 })
  })

  it('announces and speaks nothing for a reply of under five characters', async () => {
    const { deps, bus, complete } = createDeps()
    listen(deps)

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Ok.')
    await flush()

    expect(complete).not.toHaveBeenCalled()
    expect(dropped(bus)).toEqual({ pending: [], dropped: [], replies: 0 })
  })

  it('withdraws the announcements of unfinished replies on shutdown, without pushing', async () => {
    const { deps, bus, pushFallback } = createDeps()
    const llm = manualStream()
    const vr = silent({ ...deps, llm: { ...deps.llm, stream: llm.stream } })

    speakOn(bus, 't1')
    speakOn(bus, 't2')
    assistantTurn(bus, 't1', 'First reply here.')
    assistantTurn(bus, 't2', 'Second reply here.')
    await flush()
    vr.shutdown()
    await flush()

    const seen = dropped(bus)
    expect([...seen.dropped].sort()).toEqual([...seen.pending].sort())
    expect(seen.dropped).toHaveLength(2)
    expect(llm.signals[0].aborted).toBe(true)
    expect(pushFallback).not.toHaveBeenCalled()
  })
})

// ── Push fallback for a device with no connection ─────────────────

describe('voice response — offline device', () => {
  it('pushes the spoken text of a summary once, and records it for the simple view', async () => {
    const { deps, bus, sendToDeviceName, isDeviceConnected, pushFallback, synthesize } = createDeps()
    isDeviceConnected.mockReturnValue(false)
    listen(deps)

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Build succeeded.')
    await flush()

    expect(pushFallback.mock.calls).toEqual([['t1', 'Spoken text.']])
    expect(eventsOf(bus, 'presence.reply').map((e: any) => e.payload.text)).toEqual(['Spoken text.'])
    expect(audioOf(sendToDeviceName)).toHaveLength(0)
    expect(synthesize).not.toHaveBeenCalled()
  })

  it('pushes once when the connection is gone by the first clip', async () => {
    const { deps, bus, sendToDeviceName, pushFallback } = createDeps()
    sendToDeviceName.mockReturnValue(undefined)
    listen({ ...deps, synthesizeStream: ttsStream(3) })

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Build succeeded.')
    await flush()

    expect(pushFallback.mock.calls).toEqual([['t1', 'Spoken text.']])
    expect(eventsOf(bus, 'presence.reply')).toHaveLength(1)
  })

  it('pushes nothing once part of the reply has reached the device', async () => {
    const { deps, bus, sendToDeviceName, pushFallback } = createDeps()
    sendToDeviceName.mockImplementation((_name, msg) =>
      (msg.chunk as { index: number } | undefined)?.index === 0 ? 'conn-1' : undefined
    )
    listen({ ...deps, synthesizeStream: ttsStream(3) })

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Build succeeded.')
    await flush()

    expect(pushFallback).not.toHaveBeenCalled()
  })

  it('pushes nothing for an acknowledgement', async () => {
    const { deps, bus, getDeviceName, isDeviceConnected, pushFallback, complete } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    isDeviceConnected.mockReturnValue(false)
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'status', origin: { modality: 'voice', deviceId: 'dev-1' } })
    await flush()

    expect(complete).not.toHaveBeenCalled()
    expect(pushFallback).not.toHaveBeenCalled()
  })

  it('pushes nothing when the summary is SKIP', async () => {
    const { deps, bus, isDeviceConnected, pushFallback, complete } = createDeps()
    isDeviceConnected.mockReturnValue(false)
    complete.mockResolvedValue(reply('SKIP.'))
    listen(deps)

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Good to hear.')
    await flush()

    expect(pushFallback).not.toHaveBeenCalled()
    expect(eventsOf(bus, 'presence.reply.dropped')).toHaveLength(1)
  })

  it('reports a failed summary for an offline device and withdraws the announcement', async () => {
    const { deps, bus, isDeviceConnected, pushFallback, complete } = createDeps()
    isDeviceConnected.mockReturnValue(false)
    complete.mockRejectedValue(new Error('LLM down'))
    listen(deps)

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Build succeeded.')
    await flush()

    expect(pushFallback).not.toHaveBeenCalled()
    expect(eventsOf(bus, 'voice.error')[0]?.payload).toMatchObject({
      stage: 'summary-generation',
      message: 'LLM down',
      threadId: 't1'
    })
    expect(eventsOf(bus, 'presence.reply.dropped')).toHaveLength(1)
  })
})

// ── Play aloud ────────────────────────────────────────────────────

describe('voice response — speak (Play aloud)', () => {
  it('queues the text and sends its audio to the asking connection', async () => {
    const { deps, bus, sendToDeviceName, complete, pushFallback } = createDeps()
    const vr = listen(deps)

    const utterance = vr.speak({ deviceName: 'Mac', text: 'A long reply.', threadId: 't1', origin: 'tab-2' })
    await flush()

    expect(utterance).toEqual(expect.any(String))
    expect(audioOf(sendToDeviceName)).toEqual([
      [
        'Mac',
        expect.objectContaining({ kind: 'speak', utterance, threadId: 't1', text: 'Spoken text.' }),
        { origin: 'tab-2' }
      ]
    ])
    expect(complete.mock.calls[0][0]).toEqual([
      { role: 'system', content: DEFAULT_SUMMARY_SYSTEM },
      { role: 'user', content: 'Summarize this assistant response for spoken delivery:\n\nA long reply.' }
    ])
    expect(sentOf(sendToDeviceName, 'voice.summary.pending')).toHaveLength(0)
    expect(eventsOf(bus, 'presence.reply')).toHaveLength(0)
    expect(eventsOf(bus, 'presence.reply.pending')).toHaveLength(0)
    expect(pushFallback).not.toHaveBeenCalled()
  })

  it('reads the text itself when the LLM answers SKIP', async () => {
    const { deps, sendToDeviceName, complete } = createDeps()
    complete.mockResolvedValue(reply('SKIP'))
    const vr = listen(deps)

    vr.speak({ deviceName: 'Mac', text: 'Good to hear.' })
    await flush()

    expect(messagesOf(sendToDeviceName).map((m) => [m.text, m.threadId])).toEqual([['Good to hear.', '']])
  })

  it('reads the text itself, and reports the error, when the LLM fails', async () => {
    const { deps, bus, sendToDeviceName, complete } = createDeps()
    complete.mockRejectedValue(new Error('LLM down'))
    const vr = listen(deps)

    vr.speak({ deviceName: 'Mac', text: 'The report is ready.' })
    await flush()

    expect(messagesOf(sendToDeviceName).map((m) => m.text)).toEqual(['The report is ready.'])
    expect(eventsOf(bus, 'voice.error')[0]?.payload).toMatchObject({ stage: 'speak-generation' })
  })

  it('queues nothing while the device is muted', () => {
    const { deps } = createDeps()
    const vr = listen(deps)

    vr.mute('Mac', true)

    expect(vr.speak({ deviceName: 'Mac', text: 'Anything.' })).toBeUndefined()
  })
})

// ── SKIP sentinel (trivial responses skip TTS) ──────────────────────

describe('voice response — SKIP sentinel', () => {
  it('skips TTS when the summary LLM returns SKIP for a trivial response', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName, complete, synthesize } = createDeps()
    complete.mockResolvedValueOnce(reply('Spoken text.')).mockResolvedValueOnce(reply('SKIP'))
    getDeviceName.mockReturnValue('Alex Phone')
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'thanks', origin: { modality: 'voice', deviceId: 'dev-1' } })
    await flush()
    sendToDeviceName.mockClear()
    synthesize.mockClear()

    assistantTurn(bus, 't1', 'Good to hear.')
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
    expect(synthesize).not.toHaveBeenCalled()
  })
})

// ── State persistence across restarts ─────────────────────────────

describe('voice response — state persistence', () => {
  it('TTS override survives a simulated restart', async () => {
    const { deps, bus } = createDeps()
    const first = listen(deps)
    speakOn(bus, 't1')
    first.shutdown()

    const next = createDeps()
    const second = listen({ ...next.deps, dataDir: deps.dataDir })
    expect(second.getTtsOverride('t1')).toEqual({ enabled: true, deviceName: 'Alex Phone' })

    assistantTurn(next.bus, 't1', 'Post-restart response.')
    await flush()

    expect(audioOf(next.sendToDeviceName)[0]?.[0]).toBe('Alex Phone')
  })

  it('pendingVoice survives a simulated restart within the expiry window', async () => {
    const { deps, bus, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    const first = listen(deps)
    emitMessageSent(bus, {
      threadId: 't1',
      text: 'check the deploy',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    first.shutdown()

    const next = createDeps()
    listen({ ...next.deps, dataDir: deps.dataDir })
    assistantTurn(next.bus, 't1', 'Deploy looks good.')
    await flush()

    expect(audioOf(next.sendToDeviceName)[0]?.[0]).toBe('Alex Phone')
  })

  it('expired pendingVoice entries get pruned on boot', async () => {
    const { deps, bus, dataDir, sendToDeviceName } = createDeps()
    const voiceDir = path.join(dataDir, 'voice')
    fs.mkdirSync(voiceDir, { recursive: true })
    fs.writeFileSync(
      path.join(voiceDir, 'pending-voice.json'),
      JSON.stringify({
        version: 1,
        data: { t1: { deviceName: 'Alex Phone', threadId: 't1', timestamp: Date.now() - 10 * 60 * 1000 } }
      })
    )
    listen(deps)

    assistantTurn(bus, 't1', 'Stale test.')
    await flush()

    expect(audioOf(sendToDeviceName)).toHaveLength(0)
  })
})

// ── Error emission for self-healing ───────────────────────────────

describe('voice response — error emission', () => {
  const voiceError = (bus: EventBus) => eventsOf(bus, 'voice.error').map((e) => e.payload)
  const say = (bus: EventBus) =>
    emitMessageSent(bus, { threadId: 't1', text: 'test voice', origin: { modality: 'voice', deviceName: 'Mac' } })

  it('emits voice.error when TTS synthesis fails', async () => {
    const { deps, bus, synthesize } = createDeps()
    synthesize.mockRejectedValue(new Error('TTS service down'))
    listen(deps)

    say(bus)
    await flush()

    expect(voiceError(bus)).toEqual([{ stage: 'tts-synthesis', message: 'TTS service down', threadId: 't1' }])
  })

  it('emits voice.error when the acknowledgement cannot be generated', async () => {
    const { deps, bus, complete } = createDeps()
    complete.mockRejectedValue(new Error('LLM down'))
    listen(deps)

    say(bus)
    await flush()

    expect(voiceError(bus)).toEqual([{ stage: 'ack-generation', message: 'LLM down', threadId: 't1' }])
  })

  it('emits voice.error when summary generation fails', async () => {
    const { deps, bus, complete } = createDeps()
    complete.mockRejectedValue(new Error('LLM down'))
    listen(deps)

    speakOn(bus, 't1')
    assistantTurn(bus, 't1', 'Deploy complete.')
    await flush()

    expect(voiceError(bus)).toEqual([{ stage: 'summary-generation', message: 'LLM down', threadId: 't1' }])
    expect(eventsOf(bus, 'presence.reply.dropped')).toHaveLength(1)
  })
})

// ── Spoken notifications ───────────────────────────────────────────

describe('voice response — spoken notifications', () => {
  function active(name: string | undefined = 'Alex Desktop') {
    const d = createDeps()
    d.getLastActiveDeviceName.mockReturnValue(name)
    // autoTts governs voice replies only.
    d.config.mockReturnValue({ ...baseConfig, autoTts: false })
    return d
  }

  it('reads title and body, as written, on the device the user was last active on', async () => {
    const { deps, bus, sendToDeviceName, synthesize, complete } = active()
    listen(deps)

    emitNotificationSent(bus, { entityType: 'thread', entityId: 't1' })
    await flush()

    expect(synthesize.mock.calls.map(([text]) => text)).toEqual(['Build finished. All checks pass.'])
    expect(complete).not.toHaveBeenCalled()
    expect(audioOf(sendToDeviceName).map(([name, msg]) => [name, msg.kind, msg.threadId])).toEqual([
      ['Alex Desktop', 'notify', 't1']
    ])
    // A notification is no reply: the simple view gets no entry.
    expect(eventsOf(bus, 'presence.reply')).toEqual([])
    expect(sentOf(sendToDeviceName, 'voice.summary.pending')).toEqual([])
  })

  it('names no thread for a notification about something else', async () => {
    const { deps, bus, sendToDeviceName } = active()
    listen(deps)

    emitNotificationSent(bus, { entityType: 'issue', entityId: 'issue-7' })
    await flush()

    expect(messagesOf(sendToDeviceName)[0]).toMatchObject({ kind: 'notify', threadId: '' })
  })

  it('says nothing for a notification an automatic rule created', async () => {
    const { deps, bus, sendToDeviceName } = active()
    listen(deps)

    bus.emit({
      type: 'notification.created',
      timestamp: new Date().toISOString(),
      source: 'notifications',
      payload: { id: 'n2', title: 'Pipeline failed', body: 'See the log.' }
    })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
  })

  it.each([
    [
      'no device is known to be active',
      (d: ReturnType<typeof createDeps>) => d.getLastActiveDeviceName.mockReturnValue(undefined)
    ],
    ['the device has no connection', (d: ReturnType<typeof createDeps>) => d.isDeviceConnected.mockReturnValue(false)],
    [
      'no TTS service is configured',
      (d: ReturnType<typeof createDeps>) => d.config.mockReturnValue({ ...baseConfig, ttsUrl: '' })
    ]
  ])('says nothing when %s, and pushes no second copy', async (_name, arrange) => {
    const d = active()
    arrange(d)
    listen(d.deps)

    emitNotificationSent(d.bus)
    await flush()

    expect(d.sendToDeviceName).not.toHaveBeenCalled()
    expect(d.synthesize).not.toHaveBeenCalled()
    expect(d.pushFallback).not.toHaveBeenCalled()
  })

  it('says nothing on a muted device, then or after the unmute', async () => {
    const { deps, bus, sendToDeviceName } = active()
    const vr = listen(deps)

    vr.mute('Alex Desktop', true)
    emitNotificationSent(bus)
    await flush()
    vr.mute('Alex Desktop', false)
    await flush()

    expect(audioOf(sendToDeviceName)).toEqual([])
  })

  // A voice error starts a self-heal run, which may send a notification to say
  // so: speaking that one would fail and report again, with no end.
  it('reports no voice error when a notification cannot be synthesised', async () => {
    const { deps, bus, synthesize } = active()
    synthesize.mockRejectedValue(new Error('TTS service down'))
    listen(deps)

    emitNotificationSent(bus)
    await flush()

    expect(synthesize).toHaveBeenCalled()
    expect(eventsOf(bus, 'voice.error')).toEqual([])
  })

  it('reads at most 400 characters, ending on a whole word', () => {
    const spoken = notificationSpeech('Report', 'word '.repeat(200))

    expect(spoken.length).toBeLessThanOrEqual(NOTIFY_MAX_CHARS)
    expect(spoken.length).toBeGreaterThan(NOTIFY_MAX_CHARS - 5)
    expect(spoken).toMatch(/^Report\.\n(word )*word$/)
  })

  it('ends a title as a sentence, and keeps its own punctuation', () => {
    expect(notificationSpeech('Deploy done', '')).toBe('Deploy done.')
    expect(notificationSpeech('Ship it?', 'Waiting for you.')).toBe('Ship it?\nWaiting for you.')
  })
})

// ── One speaker per utterance ──────────────────────────────────────

describe('voice response — speaker', () => {
  it('asks for the originating connection to speak the ack and the summary', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockImplementation((id) => (id === 'tab-1' ? 'Mac' : undefined))
    sendToDeviceName.mockImplementation((_name, msg) => (msg.audio ? 'tab-1' : undefined))
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'status please', origin: { modality: 'voice', deviceId: 'tab-1' } })
    await flush()
    assistantTurn(bus, 't1', 'All builds pass.')
    await flush()

    expect(audioOf(sendToDeviceName).map(([, msg, hints]) => [msg.kind, hints])).toEqual([
      ['ack', { origin: 'tab-1' }],
      ['summary', { origin: 'tab-1' }]
    ])
  })

  it('keeps a reply on the connection that spoke it, under one utterance id', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    sendToDeviceName.mockImplementation((_name, msg) => (msg.audio ? 'node' : undefined))
    listen({ ...deps, synthesizeStream: ttsStream(3) })

    speakOn(bus, 't2', 'Mac')
    assistantTurn(bus, 't2', 'A longer reply to read aloud.')
    await flush()

    expect(audioOf(sendToDeviceName).map(([, msg, hints]) => [(msg.chunk as any).index, hints])).toEqual([
      [0, {}],
      [1, { current: 'node' }],
      [2, { current: 'node' }]
    ])
    expect(new Set(messagesOf(sendToDeviceName).map((m) => m.utterance)).size).toBe(1)
  })
})

// ── Acknowledgment at arrival ─────────────────────────────────────

function emitArrival(bus: EventBus, payload: Record<string, unknown>): void {
  bus.emit({ type: 'chat.message.origin', timestamp: new Date().toISOString(), source: 'chat', payload })
}

const voiceOrigin = (deviceName: string) => ({ modality: 'voice', deviceId: `dev-${deviceName}`, deviceName })

describe('voice response — acknowledgment at arrival', () => {
  it('an idle thread: one ack at arrival, none again at dispatch, the reply on the same device', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen(deps)

    emitArrival(bus, { threadId: 't1', queueId: 'q1', text: 'status', origin: voiceOrigin('Phone') })
    emitMessageSent(bus, { threadId: 't1', queueId: 'q1', text: 'status', origin: voiceOrigin('Phone') })
    await flush()
    assistantTurn(bus, 't1', 'All services healthy.')
    await flush()

    expect(messagesOf(sendToDeviceName).map((m) => [m.kind, m.threadId])).toEqual([
      ['ack', 't1'],
      ['summary', 't1']
    ])
    expect(audioOf(sendToDeviceName).map(([name]) => name)).toEqual(['Phone', 'Phone'])
  })

  it('a message queued behind a running turn gets its ack at arrival, once', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen(deps)

    // The thread is busy: the message arrives, and is not dispatched yet.
    emitArrival(bus, { threadId: 't1', queueId: 'q2', text: 'and the lights?', origin: voiceOrigin('Phone') })
    await flush()
    expect(messagesOf(sendToDeviceName).map((m) => m.kind)).toEqual(['ack'])

    // The turn ahead finishes and the message is dispatched: no second ack.
    emitMessageSent(bus, { threadId: 't1', queueId: 'q2', text: 'and the lights?', origin: voiceOrigin('Phone') })
    await flush()
    expect(messagesOf(sendToDeviceName).map((m) => m.kind)).toEqual(['ack'])
  })

  it('a dispatch whose arrival was never seen still gets its ack', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen(deps)

    emitMessageSent(bus, { threadId: 't1', queueId: 'q9', text: 'hello', origin: voiceOrigin('Phone') })
    await flush()

    expect(messagesOf(sendToDeviceName).map((m) => m.kind)).toEqual(['ack'])
  })

  it('the earlier turn’s reply neither kills the queued message’s ack nor takes its record', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    const vr = silent(deps)

    // Turn A is a voice message from the phone; its ack is playing (never reported).
    emitArrival(bus, { threadId: 't1', queueId: 'qA', text: 'first', origin: voiceOrigin('Phone') })
    emitMessageSent(bus, { threadId: 't1', queueId: 'qA', text: 'first', origin: voiceOrigin('Phone') })
    await flush()
    // Message B, from the laptop, arrives while A runs: its ack waits behind A's.
    emitArrival(bus, { threadId: 't1', queueId: 'qB', text: 'second', origin: voiceOrigin('Laptop') })
    await flush()
    // A's reply arrives. It answers A, on the phone; B's ack is not stale.
    assistantTurn(bus, 't1', 'The first answer.')
    await flush()
    vr.stop('Phone')
    await flush()

    const byDevice = (name: string) =>
      audioOf(sendToDeviceName)
        .filter(([device]) => device === name)
        .map(([, msg]) => (msg as any).kind)
    expect(byDevice('Phone')).toEqual(['ack', 'summary'])
    expect(byDevice('Laptop')).toEqual(['ack'])

    // B is dispatched, and its reply goes to the laptop, once.
    vr.stop('Laptop')
    emitMessageSent(bus, { threadId: 't1', queueId: 'qB', text: 'second', origin: voiceOrigin('Laptop') })
    assistantTurn(bus, 't1', 'The second answer.')
    await flush()
    expect(byDevice('Laptop')).toEqual(['ack', 'summary'])
    assistantTurn(bus, 't1', 'A stray turn.')
    await flush()
    expect(byDevice('Laptop')).toEqual(['ack', 'summary'])
  })

  it('a turn that finishes while the message still waits does not take its record', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    listen(deps)

    emitArrival(bus, { threadId: 't1', queueId: 'qB', text: 'second', origin: voiceOrigin('Phone') })
    await flush()
    sendToDeviceName.mockClear()
    // A typed message's turn completes first.
    assistantTurn(bus, 't1', 'Answer to the typed message.')
    await flush()
    expect(sendToDeviceName).not.toHaveBeenCalled()

    emitMessageSent(bus, { threadId: 't1', queueId: 'qB', text: 'second', origin: voiceOrigin('Phone') })
    assistantTurn(bus, 't1', 'Answer to the spoken message.')
    await flush()
    expect(messagesOf(sendToDeviceName).map((m) => m.kind)).toEqual(['summary'])
  })

  it('a reply to a message makes only that message’s unplayed ack stale', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()

    // The phone is busy with a "Play aloud", so both acks wait.
    const vr = silent(deps)
    vr.speak({ deviceName: 'Phone', text: 'Reading something long.', threadId: 'other' })
    await flush()
    emitArrival(bus, { threadId: 't1', queueId: 'qA', text: 'first', origin: voiceOrigin('Phone') })
    emitMessageSent(bus, { threadId: 't1', queueId: 'qA', text: 'first', origin: voiceOrigin('Phone') })
    emitArrival(bus, { threadId: 't1', queueId: 'qB', text: 'second', origin: voiceOrigin('Phone') })
    assistantTurn(bus, 't1', 'The first answer.')
    await flush()
    vr.stop('Phone')
    await flush()
    vr.stop('Phone')
    await flush()
    vr.stop('Phone')
    await flush()

    const kinds = messagesOf(sendToDeviceName).map((m) => `${m.kind}:${m.threadId}`)
    // A's ack was overtaken by A's reply; B's ack was not.
    expect(kinds).toEqual(['speak:other', 'ack:t1', 'summary:t1'])
  })
})

describe('voice response — voice.speech.settled', () => {
  it('records how each job ended and when', async () => {
    const { deps, bus } = createDeps()
    listen(deps)

    emitArrival(bus, { threadId: 't1', queueId: 'q1', text: 'status', origin: voiceOrigin('Phone') })
    await flush()

    const [settled] = eventsOf(bus, 'voice.speech.settled')
    expect(settled?.payload).toMatchObject({
      kind: 'ack',
      threadId: 't1',
      queueId: 'q1',
      end: 'played',
      delivered: 1
    })
    const p = settled!.payload as Record<string, unknown>
    expect(typeof p.jobId).toBe('string')
    for (const key of ['enqueuedAt', 'textReadyAt', 'firstClipSentAt', 'settledAt']) {
      expect(typeof p[key]).toBe('number')
    }
    expect(p.settledAt as number).toBeGreaterThanOrEqual(p.firstClipSentAt as number)
  })
})
