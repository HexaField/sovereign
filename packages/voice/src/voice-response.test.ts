import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createVoiceResponse } from './voice-response.js'
import type { VoiceResponseDeps, LlmCompleter, VoiceResponseConfig } from './voice-response.js'
import type { EventBus, BusEvent } from '@sovereign/core'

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

/** Drain the microtask queue across several macrotask ticks — enough for
 *  the ack/summary pipelines' chained awaits (getRecentTurns → llm.complete
 *  → synthesize) to settle before assertions run. */
async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const tmpDirs: string[] = []

afterEach(() => {
  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true })
    } catch {
      /* already gone */
    }
  }
  tmpDirs.length = 0
})

function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-test-'))
  tmpDirs.push(d)
  return d
}

function createDeps(): {
  deps: VoiceResponseDeps
  bus: EventBus
  sendToDeviceName: ReturnType<typeof vi.fn>
  getDeviceName: ReturnType<typeof vi.fn>
  getLastActiveDeviceName: ReturnType<typeof vi.fn>
  dataDir: string
} {
  const bus = createMockBus()
  const sendToDeviceName = vi.fn()
  const getDeviceName = vi.fn((_deviceId: string): string | undefined => undefined)
  // No activity known by default: override summaries fall back to the stored name.
  const getLastActiveDeviceName = vi.fn((): string | undefined => undefined)
  const synthesize = vi.fn(async (_text: string) => ({ audio: Buffer.from('fake-audio'), durationMs: 10 }))
  const llm: LlmCompleter = {
    complete: vi.fn(async () => ({ choices: [{ message: { content: 'Spoken text.' } }] }))
  }
  const getRecentTurns = vi.fn(async () => [])
  const config = vi.fn(
    (): VoiceResponseConfig => ({
      autoTts: true,
      ttsUrl: 'http://tts.local',
      ackDelayMs: 0,
      ackSystemPrompt: '',
      summarySystemPrompt: ''
    })
  )

  const dataDir = makeTmpDir()

  const deps: VoiceResponseDeps = {
    bus,
    synthesize,
    llm,
    getRecentTurns,
    sendToDeviceName,
    getDeviceName,
    getLastActiveDeviceName,
    config,
    dataDir
  }
  return { deps, bus, sendToDeviceName, getDeviceName, getLastActiveDeviceName, dataDir }
}

function emitMessageSent(bus: EventBus, payload: Record<string, unknown>): void {
  bus.emit({ type: 'chat.message.sent', timestamp: new Date().toISOString(), source: 'chat', payload })
}

function emitTurnCompleted(bus: EventBus, payload: Record<string, unknown>): void {
  bus.emit({ type: 'chat.turn.completed', timestamp: new Date().toISOString(), source: 'chat', payload })
}

// --- Tests ---

describe('voice response — device-name routing', () => {
  it('routes the ack pipeline via sendToDeviceName using the live wsHandler-known name', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockImplementation((deviceId: string) => (deviceId === 'dev-1' ? 'Alex Phone' : undefined))
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()

    const pendingCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.ack.pending')
    const audioCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(pendingCall?.[0]).toBe('Alex Phone')
    expect(audioCall?.[0]).toBe('Alex Phone')
    expect(audioCall?.[1]).toMatchObject({ kind: 'ack', threadId: 't1' })

    vr.shutdown()
  })

  it('falls back to origin.deviceName when the wsHandler carries no live name yet', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue(undefined) // simulates the ws.device-name announcement racing behind the HTTP send
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1', deviceName: 'Alex Phone' }
    })
    await flush()

    const audioCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(audioCall?.[0]).toBe('Alex Phone')

    vr.shutdown()
  })

  it('skips routing and logs a warning when no device name resolves from either source', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue(undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no device name'))

    warnSpy.mockRestore()
    vr.shutdown()
  })

  it('ignores non-voice-originated messages entirely', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'a typed message', origin: { modality: 'text', deviceId: 'dev-1' } })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
    vr.shutdown()
  })

  // The regression this whole feature fixes: a page refresh mints a fresh
  // deviceId, so the wsHandler forgets the old deviceId → name mapping by
  // the time the assistant turn completes. The summary pipeline must still
  // reach the tab because it routes off the deviceName captured when the
  // voice message entered — never re-resolved from the (now stale) deviceId.
  it('routes the summary pipeline to the deviceName captured at message time, surviving a mid-turn deviceId change', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockImplementation((deviceId: string) => (deviceId === 'dev-1' ? 'Alex Phone' : undefined))
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    sendToDeviceName.mockClear()

    // Simulate the refresh: the old connection drops, so its deviceId no
    // longer resolves to a name. A real refresh also mints a new deviceId
    // for the reconnecting tab, but the pending-voice origin never looks
    // that up again — it already holds the captured name.
    getDeviceName.mockReturnValue(undefined)

    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Done — lights on.' } })
    await flush()

    const pendingCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.summary.pending')
    const audioCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(pendingCall?.[0]).toBe('Alex Phone')
    expect(audioCall?.[0]).toBe('Alex Phone')
    expect(audioCall?.[1]).toMatchObject({ kind: 'summary', threadId: 't1' })

    vr.shutdown()
  })

  it('emits presence.reply with the summary text for the simple conversation log', async () => {
    const { deps, bus, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'check the deploy',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    ;(bus.emit as ReturnType<typeof vi.fn>).mockClear()

    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'All services healthy.' } })
    await flush()

    const replyEvents = (bus.emit as ReturnType<typeof vi.fn>).mock.calls
      .map(([e]: any) => e)
      .filter((e: BusEvent) => e.type === 'presence.reply')
    expect(replyEvents).toHaveLength(1)
    expect(replyEvents[0].payload).toEqual({ modality: 'voice', text: 'Spoken text.', threadId: 't1' })
    expect(replyEvents[0].source).toBe('voice-response')

    vr.shutdown()
  })

  it('clears the pending voice origin after the summary fires (one-shot per message)', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Done — lights on.' } })
    await flush()
    sendToDeviceName.mockClear()

    // A second completion for the same thread without a new voice message
    // finds no pending origin — the summary pipeline must not fire again.
    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'A follow-up turn.' } })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
    vr.shutdown()
  })
})

// ── TTS override (cross-device sync) ─────────────────────────────────

function emitTtsOverride(
  bus: EventBus,
  payload: { threadId: string; enabled: boolean; deviceName?: string | null }
): void {
  bus.emit({
    type: 'voice.tts-override',
    timestamp: new Date().toISOString(),
    source: 'ws',
    payload
  })
}

describe('voice response — TTS override toggle', () => {
  it('emits voice.tts-override.state with enabled=true when toggled on', async () => {
    const { deps, bus } = createDeps()
    const vr = createVoiceResponse(deps)

    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    await flush()

    const stateEvents = (bus.emit as ReturnType<typeof vi.fn>).mock.calls
      .map(([e]: any) => e)
      .filter((e: any) => e.type === 'voice.tts-override.state')
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0].payload).toMatchObject({
      threadId: 't1',
      enabled: true,
      deviceName: 'Alex Phone'
    })

    vr.shutdown()
  })

  it('emits voice.tts-override.state with enabled=false when toggled off', async () => {
    const { deps, bus } = createDeps()
    const vr = createVoiceResponse(deps)

    // Turn on first
    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    await flush()
    ;(bus.emit as ReturnType<typeof vi.fn>).mockClear()

    // Turn off
    emitTtsOverride(bus, { threadId: 't1', enabled: false })
    await flush()

    const stateEvents = (bus.emit as ReturnType<typeof vi.fn>).mock.calls
      .map(([e]: any) => e)
      .filter((e: any) => e.type === 'voice.tts-override.state')
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0].payload).toMatchObject({
      threadId: 't1',
      enabled: false,
      deviceName: null
    })

    vr.shutdown()
  })

  it('routes TTS to the override device on assistant turn completion (non-voice origin)', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    const vr = createVoiceResponse(deps)

    // Enable TTS override (no voice message needed)
    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    await flush()

    // Simulate a text-originated assistant turn completing
    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Build succeeded.' } })
    await flush()

    // Summary pipeline should fire for the override device
    const pendingCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.summary.pending')
    const audioCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(pendingCall?.[0]).toBe('Alex Phone')
    expect(audioCall?.[0]).toBe('Alex Phone')

    vr.shutdown()
  })

  it('re-toggling from a different device updates the target device', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    const vr = createVoiceResponse(deps)

    // Toggle on from phone
    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    await flush()

    // Toggle on from desktop (overrides phone)
    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Desktop' })
    await flush()

    // Assistant turn should route to the desktop, not the phone
    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Done.' } })
    await flush()

    const audioCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(audioCall?.[0]).toBe('Alex Desktop')

    vr.shutdown()
  })

  it('routes override summaries to the device the user was last active on, not the one that switched TTS on', async () => {
    const { deps, bus, sendToDeviceName, getLastActiveDeviceName } = createDeps()
    const vr = createVoiceResponse(deps)

    // Switched on from the phone…
    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    await flush()

    // …then the user moved to the desktop.
    getLastActiveDeviceName.mockReturnValue('Alex Desktop')

    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Build succeeded.' } })
    await flush()

    const pendingCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.summary.pending')
    const audioCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(pendingCall?.[0]).toBe('Alex Desktop')
    expect(audioCall?.[0]).toBe('Alex Desktop')
    expect(sendToDeviceName.mock.calls.some(([name]: any[]) => name === 'Alex Phone')).toBe(false)
    // The override still names the device that switched it on (the client's speaker icon reads it).
    expect(vr.getTtsOverride('t1')).toEqual({ enabled: true, deviceName: 'Alex Phone' })

    vr.shutdown()
  })

  it('fires TTS via override even when autoTts is false', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    ;(deps.config as ReturnType<typeof vi.fn>).mockReturnValue({
      autoTts: false,
      ttsUrl: 'http://tts.local',
      ackDelayMs: 0,
      ackSystemPrompt: '',
      summarySystemPrompt: ''
    })
    const vr = createVoiceResponse(deps)

    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    await flush()

    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Build succeeded.' } })
    await flush()

    const audioCall = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(audioCall?.[0]).toBe('Alex Phone')

    vr.shutdown()
  })

  it('does not fire voice-origin TTS when autoTts is false', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    ;(deps.config as ReturnType<typeof vi.fn>).mockReturnValue({
      autoTts: false,
      ttsUrl: 'http://tts.local',
      ackDelayMs: 0,
      ackSystemPrompt: '',
      summarySystemPrompt: ''
    })
    getDeviceName.mockReturnValue('Alex Phone')
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'turn the lights on',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()

    vr.shutdown()
  })

  it('does not fire the summary pipeline after TTS override is toggled off', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    const vr = createVoiceResponse(deps)

    // Toggle on, then off
    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    await flush()
    emitTtsOverride(bus, { threadId: 't1', enabled: false })
    await flush()
    sendToDeviceName.mockClear()

    // Assistant turn — should NOT trigger TTS
    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Silent response.' } })
    await flush()

    expect(sendToDeviceName).not.toHaveBeenCalled()
    vr.shutdown()
  })

  it('getTtsOverride returns current state for a thread', () => {
    const { deps, bus } = createDeps()
    const vr = createVoiceResponse(deps)

    // Initially off
    expect(vr.getTtsOverride('t1')).toEqual({ enabled: false, deviceName: null })

    // Toggle on
    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })

    expect(vr.getTtsOverride('t1')).toEqual({ enabled: true, deviceName: 'Alex Phone' })

    // Toggle off
    emitTtsOverride(bus, { threadId: 't1', enabled: false })

    expect(vr.getTtsOverride('t1')).toEqual({ enabled: false, deviceName: null })

    vr.shutdown()
  })
})

// ── SKIP sentinel (trivial responses skip TTS) ──────────────────────

describe('voice response — SKIP sentinel', () => {
  it('skips TTS when the summary LLM returns SKIP for a trivial response', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    // Override the LLM to return the SKIP sentinel
    ;(deps.llm.complete as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      choices: [{ message: { content: 'Spoken text.' } }]
    }) // ack call
    ;(deps.llm.complete as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      choices: [{ message: { content: 'SKIP' } }]
    }) // summary call
    getDeviceName.mockReturnValue('Alex Phone')
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'thanks',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    sendToDeviceName.mockClear()

    // Assistant responds with something trivial like "Good to hear."
    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Good to hear.' } })
    await flush()

    // No summary.pending or summary audio should have been sent
    const summaryPending = sendToDeviceName.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.summary.pending')
    const summaryAudio = sendToDeviceName.mock.calls.find(
      ([, msg]: any[]) => msg.type === 'voice.tts.audio' && msg.kind === 'summary'
    )
    expect(summaryPending).toBeUndefined()
    expect(summaryAudio).toBeUndefined()

    vr.shutdown()
  })

  it('still delivers TTS when the summary LLM returns real content', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'how did the build go?',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    sendToDeviceName.mockClear()

    emitTurnCompleted(bus, {
      threadId: 't1',
      turn: { role: 'assistant', content: 'Build succeeded with 3 warnings.' }
    })
    await flush()

    const summaryAudio = sendToDeviceName.mock.calls.find(
      ([, msg]: any[]) => msg.type === 'voice.tts.audio' && msg.kind === 'summary'
    )
    expect(summaryAudio).toBeDefined()
    expect(summaryAudio?.[0]).toBe('Alex Phone')

    vr.shutdown()
  })
})

// ── State persistence across restarts ─────────────────────────────

describe('voice response — state persistence', () => {
  it('TTS override survives a simulated restart', async () => {
    const { deps, bus } = createDeps()
    const vr1 = createVoiceResponse(deps)

    emitTtsOverride(bus, { threadId: 't1', enabled: true, deviceName: 'Alex Phone' })
    expect(vr1.getTtsOverride('t1')).toEqual({ enabled: true, deviceName: 'Alex Phone' })
    vr1.shutdown()

    // Simulate restart — new instance, same dataDir
    const bus2 = createMockBus()
    const sendToDeviceName2 = vi.fn()
    const vr2 = createVoiceResponse({ ...deps, bus: bus2, sendToDeviceName: sendToDeviceName2 })

    expect(vr2.getTtsOverride('t1')).toEqual({ enabled: true, deviceName: 'Alex Phone' })

    emitTurnCompleted(bus2, { threadId: 't1', turn: { role: 'assistant', content: 'Post-restart response.' } })
    await flush()

    const audioCall = sendToDeviceName2.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(audioCall?.[0]).toBe('Alex Phone')

    vr2.shutdown()
  })

  it('pendingVoice survives a simulated restart within the expiry window', async () => {
    const { deps, bus, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    const vr1 = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'check the deploy',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()
    vr1.shutdown()

    // Simulate restart
    const bus2 = createMockBus()
    const sendToDeviceName2 = vi.fn()
    const vr2 = createVoiceResponse({ ...deps, bus: bus2, sendToDeviceName: sendToDeviceName2 })

    emitTurnCompleted(bus2, { threadId: 't1', turn: { role: 'assistant', content: 'Deploy looks good.' } })
    await flush()

    const audioCall = sendToDeviceName2.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(audioCall?.[0]).toBe('Alex Phone')

    vr2.shutdown()
  })

  it('expired pendingVoice entries get pruned on boot', async () => {
    const { deps, dataDir } = createDeps()

    // Seed a stale pending-voice entry directly on disk
    const voiceDir = path.join(dataDir, 'voice')
    fs.mkdirSync(voiceDir, { recursive: true })
    fs.writeFileSync(
      path.join(voiceDir, 'pending-voice.json'),
      JSON.stringify({
        version: 1,
        data: { t1: { deviceName: 'Alex Phone', threadId: 't1', timestamp: Date.now() - 10 * 60 * 1000 } }
      })
    )

    const bus2 = createMockBus()
    const sendToDeviceName2 = vi.fn()
    const vr = createVoiceResponse({ ...deps, bus: bus2, sendToDeviceName: sendToDeviceName2 })

    // Turn completes — stale entry should have been pruned, no TTS fires
    emitTurnCompleted(bus2, { threadId: 't1', turn: { role: 'assistant', content: 'Stale test.' } })
    await flush()

    const audioCall = sendToDeviceName2.mock.calls.find(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(audioCall).toBeUndefined()

    vr.shutdown()
  })
})

// ── Error emission for self-healing ───────────────────────────────

describe('voice response — error emission', () => {
  it('emits voice.error on the bus when TTS synthesis fails', async () => {
    const { deps, bus, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    ;(deps.synthesize as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('TTS service down'))
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'test voice',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()

    const errorEmit = (bus.emit as ReturnType<typeof vi.fn>).mock.calls.find(
      (args: any[]) => (args[0] as BusEvent).type === 'voice.error'
    )
    expect(errorEmit).toBeDefined()
    expect((errorEmit![0] as BusEvent).payload).toMatchObject({
      stage: 'ack-generation',
      message: 'TTS service down'
    })

    vr.shutdown()
  })

  it('emits voice.error when summary generation fails', async () => {
    const { deps, bus, getDeviceName } = createDeps()
    getDeviceName.mockReturnValue('Alex Phone')
    let callCount = 0
    ;(deps.synthesize as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      callCount++
      if (callCount > 1) throw new Error('synthesis failed')
      return { audio: Buffer.from('fake'), durationMs: 10 }
    })
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, {
      threadId: 't1',
      text: 'run the deploy',
      origin: { modality: 'voice', deviceId: 'dev-1' }
    })
    await flush()

    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'Deploy complete.' } })
    await flush()

    const errorEmit = (bus.emit as ReturnType<typeof vi.fn>).mock.calls.find(
      (args: any[]) =>
        (args[0] as BusEvent).type === 'voice.error' &&
        ((args[0] as BusEvent).payload as any).stage === 'summary-generation'
    )
    expect(errorEmit).toBeDefined()

    vr.shutdown()
  })
})

// ── One speaker per utterance ──────────────────────────────────────

describe('voice response — speaker', () => {
  it('asks for the originating connection to speak the ack and the first summary chunk', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockImplementation((id: string) => (id === 'tab-1' ? 'Mac' : undefined))
    const vr = createVoiceResponse(deps)

    emitMessageSent(bus, { threadId: 't1', text: 'status please', origin: { modality: 'voice', deviceId: 'tab-1' } })
    await flush()
    emitTurnCompleted(bus, { threadId: 't1', turn: { role: 'assistant', content: 'All builds pass.' } })
    await flush()

    const audio = sendToDeviceName.mock.calls.filter(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(audio.map(([, msg, speakers]: any[]) => [msg.kind, speakers])).toEqual([
      ['ack', ['tab-1']],
      ['summary', ['tab-1']]
    ])
    vr.shutdown()
  })

  /** A streaming TTS stand-in: one onChunk per sentence, chunk indices from `first`. */
  const streamOf = (total: number, first = 0) =>
    vi.fn(async (_text: string, onChunk: (c: any) => void) => {
      for (let index = first; index < total; index++) {
        onChunk({
          index,
          total,
          sentence: `s${index}`,
          audio: Buffer.from('a'),
          durationMs: 1,
          done: index === total - 1
        })
      }
    })

  const audioSpeakers = (send: ReturnType<typeof vi.fn>) =>
    send.mock.calls
      .filter(([, msg]: any[]) => msg.type === 'voice.tts.audio')
      .map(([, msg, speakers]: any[]) => [msg.chunk?.index, speakers])

  it('tags every audio message with an utterance id: one per reply, shared by its chunks', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockImplementation(() => 'Mac')
    const vr = createVoiceResponse({ ...deps, synthesizeStream: streamOf(3) })

    emitMessageSent(bus, { threadId: 't5', text: 'status?', origin: { modality: 'voice', deviceId: 'd1' } })
    await flush()
    emitTurnCompleted(bus, { threadId: 't5', turn: { role: 'assistant', content: 'A reply in three parts.' } })
    emitTtsOverride(bus, { threadId: 't6', enabled: true, deviceName: 'Mac' })
    emitTurnCompleted(bus, { threadId: 't6', turn: { role: 'assistant', content: 'Another thread’s reply.' } })
    await flush()

    const audio = sendToDeviceName.mock.calls
      .map(([, msg]: any[]) => msg)
      .filter((m: any) => m.type === 'voice.tts.audio')
    const ids = (thread: string, kind: string) =>
      new Set(audio.filter((m: any) => m.threadId === thread && m.kind === kind).map((m: any) => m.utterance))
    expect(audio.every((m: any) => typeof m.utterance === 'string' && m.utterance.length > 0)).toBe(true)
    const [ack] = ids('t5', 'ack')
    const [summary5] = ids('t5', 'summary')
    const [summary6] = ids('t6', 'summary')
    expect(ids('t5', 'summary').size).toBe(1) // all three chunks share one id
    expect(new Set([ack, summary5, summary6]).size).toBe(3)
    vr.shutdown()
  })

  it('an ack on the same thread mid-stream leaves the streaming reply its utterance id and speaker', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    sendToDeviceName.mockImplementation((_name: string, msg: any) => (msg.audio ? 'node' : undefined))
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const synthesizeStream = vi.fn(async (_text: string, onChunk: (c: any) => void) => {
      const chunk = (index: number) =>
        onChunk({ index, total: 2, sentence: `s${index}`, audio: Buffer.from('a'), durationMs: 1, done: index === 1 })
      chunk(0)
      await gate
      chunk(1)
    })
    const vr = createVoiceResponse({ ...deps, synthesizeStream })

    emitTtsOverride(bus, { threadId: 't7', enabled: true, deviceName: 'Mac' })
    emitTurnCompleted(bus, { threadId: 't7', turn: { role: 'assistant', content: 'A reply in two parts.' } })
    await flush()
    emitMessageSent(bus, { threadId: 't7', text: 'one more thing', origin: { modality: 'voice', deviceName: 'Mac' } })
    await flush()
    release()
    await flush()

    const audio = sendToDeviceName.mock.calls.filter(([, msg]: any[]) => msg.type === 'voice.tts.audio')
    expect(audio.map(([, msg]: any[]) => msg.kind)).toEqual(['summary', 'ack', 'summary'])
    const [[, first], [, ack, ackSpeakers], [, second, secondSpeakers]] = audio
    expect(second.utterance).toBe(first.utterance)
    expect(ack.utterance).not.toBe(first.utterance)
    expect(ackSpeakers).not.toContain('node')
    expect(secondSpeakers).toEqual(['node'])
    vr.shutdown()
  })

  it('keeps every later chunk of a reply on the connection that spoke the chunk before it', async () => {
    const { deps, bus, sendToDeviceName } = createDeps()
    sendToDeviceName.mockImplementation((_name: string, msg: any) => (msg.audio ? 'node' : undefined))
    const vr = createVoiceResponse({ ...deps, synthesizeStream: streamOf(3) })

    emitTtsOverride(bus, { threadId: 't2', enabled: true, deviceName: 'Mac' })
    emitTurnCompleted(bus, { threadId: 't2', turn: { role: 'assistant', content: 'A longer reply to read aloud.' } })
    await flush()

    expect(audioSpeakers(sendToDeviceName)).toEqual([
      [0, []],
      [1, ['node']],
      [2, ['node']]
    ])
    vr.shutdown()
  })

  it('forgets the speaker between replies, so an old one never claims a new reply', async () => {
    const { deps, bus, sendToDeviceName, getDeviceName } = createDeps()
    getDeviceName.mockImplementation((id: string) => (id === 'tab-B' ? 'Mac' : undefined))
    sendToDeviceName.mockImplementation((_name: string, msg: any) => (msg.audio ? 'tab-A' : undefined))
    const stream = streamOf(2)
    const vr = createVoiceResponse({ ...deps, synthesizeStream: stream })

    // Reply 1 plays on tab A.
    emitTtsOverride(bus, { threadId: 't3', enabled: true, deviceName: 'Mac' })
    emitTurnCompleted(bus, { threadId: 't3', turn: { role: 'assistant', content: 'First reply here.' } })
    await flush()
    sendToDeviceName.mockClear()

    // Reply 2 comes from tab B and its chunk 0 fails: chunk 1 must ask for B, not A.
    stream.mockImplementation(streamOf(2, 1))
    emitMessageSent(bus, { threadId: 't3', text: 'and now?', origin: { modality: 'voice', deviceId: 'tab-B' } })
    await flush()
    emitTurnCompleted(bus, { threadId: 't3', turn: { role: 'assistant', content: 'Second reply here.' } })
    await flush()

    const chunks = audioSpeakers(sendToDeviceName).filter(([index]) => index !== undefined)
    expect(chunks).toEqual([[1, ['tab-B']]])
    vr.shutdown()
  })
})
