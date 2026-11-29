// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initTtsPlayer, interruptTts, isTtsPlaying, playBase64Audio, stopSpeechHere } from './tts-player.js'
import type { WsStore } from '../../ws/ws-store.js'

// jsdom implements no media playback; the lock-screen keep-alive stays out of these tests.
vi.mock('./media-session.js', () => ({
  startMediaKeepAlive: vi.fn(),
  updateNowPlaying: vi.fn(),
  isKeepAliveActive: () => true
}))

// --- Helpers ---

/** A minimal WsStore stand-in: `on()` records handlers per message type and
 *  `fire()` invokes them, mirroring how the real store dispatches a parsed
 *  server frame to its listeners. */
function createMockWsStore(): WsStore & { fire: (type: string, msg: unknown) => void } {
  const handlers = new Map<string, Set<(msg: any) => void>>()
  return {
    connected: () => true,
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    on: vi.fn((type: string, handler: (msg: any) => void) => {
      if (!handlers.has(type)) handlers.set(type, new Set())
      handlers.get(type)!.add(handler)
      return () => {
        handlers.get(type)?.delete(handler)
      }
    }),
    onBinary: vi.fn(() => () => {}),
    send: vi.fn(),
    close: vi.fn(),
    fire: (type: string, msg: unknown) => {
      const set = handlers.get(type)
      if (set) for (const h of [...set]) h(msg)
    }
  } as unknown as WsStore & { fire: (type: string, msg: unknown) => void }
}

/** Installs a fake AudioContext once for the whole file. `getAudioContext`
 *  inside the module under test caches its instance on first use and keeps
 *  it for the module's lifetime, so re-installing a fresh mock class per
 *  test would not take effect after the first playback — spies stay
 *  constant instead and each test clears their call history. */
function installFakeAudioContext() {
  /** Seconds each decoded clip lasts. */
  const CLIP_S = 0.02
  const start = vi.fn()
  /** Where on the audio clock each clip was scheduled. */
  const schedule: { name: string; at: number; endsAt: number }[] = []
  const connect = vi.fn()
  // Each decoded "buffer" is named after the clip's text, so tests can read the play order.
  const decodeAudioData = vi.fn(async (data: ArrayBuffer) => {
    const name = new TextDecoder().decode(data)
    if (name.startsWith('broken')) throw new Error('not audio')
    return { name, duration: CLIP_S }
  })
  const MockAudioContext = vi.fn().mockImplementation(function (this: any) {
    const born = performance.now()
    const clock = () => (performance.now() - born) / 1000
    this.state = 'running'
    Object.defineProperty(this, 'currentTime', { get: clock })
    this.destination = {}
    this.decodeAudioData = decodeAudioData
    // A source sounds from its start time for the clip's length, then fires onended (stop ends it at once).
    this.createBufferSource = vi.fn(() => {
      let timers: ReturnType<typeof setTimeout>[] = []
      const source: any = { buffer: null, connect, onended: null }
      const end = () => {
        timers.forEach(clearTimeout)
        timers = []
        const ended = source.onended
        source.onended = null
        ended?.()
      }
      source.start = vi.fn((when = 0) => {
        // The schedule keeps what was asked; a time already past plays at once.
        schedule.push({ name: source.buffer.name, at: when, endsAt: when + source.buffer.duration })
        const at = Math.max(when, clock())
        const endsAt = at + source.buffer.duration
        timers = [
          setTimeout(() => start(source.buffer.name), (at - clock()) * 1000),
          setTimeout(end, (endsAt - clock()) * 1000)
        ]
      })
      source.stop = vi.fn(end)
      return source
    })
    const param = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }
    this.createOscillator = vi.fn(() => ({
      frequency: { value: 0 },
      connect: vi.fn((node: any) => node),
      start: vi.fn(() => start('cue')),
      stop: vi.fn()
    }))
    this.createGain = vi.fn(() => ({ gain: param, connect: vi.fn() }))
    this.resume = vi.fn().mockResolvedValue(undefined)
  })
  Object.defineProperty(globalThis, 'AudioContext', { value: MockAudioContext, writable: true, configurable: true })
  return { start, schedule, connect, decodeAudioData }
}

const AUDIO_B64 = Buffer.from('fake-wav-bytes').toString('base64')

const { start, schedule, connect, decodeAudioData } = installFakeAudioContext()

/** Long enough for a clip to start sounding, too short for it to end. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

describe('tts-player', () => {
  beforeEach(() => {
    interruptTts()
    start.mockClear()
    schedule.length = 0
    connect.mockClear()
    decodeAudioData.mockClear()
  })

  afterEach(() => {
    interruptTts()
  })

  // The server picks one connection per device name to carry the audio;
  // every tab plays whatever audio reaches it, at once.
  it('plays a message that carries audio', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)

    ws.fire('voice.tts.audio', { threadId: 't1', kind: 'ack', text: 'Looking into it.', audio: AUDIO_B64 })
    await tick()

    expect(start).toHaveBeenCalledTimes(1)
    cleanup()
  })

  /** One clip as the server sends it: part `index` of reply `utterance`. */
  const speechClip = (ws: ReturnType<typeof createMockWsStore>, utterance: string, index: number, done = false) =>
    ws.fire('voice.tts.audio', {
      type: 'voice.tts.audio',
      threadId: 't1',
      kind: 'summary',
      utterance,
      audio: Buffer.from(`${utterance}${index}`).toString('base64'),
      chunk: { index, done },
      durationMs: 20
    })
  const sent = (ws: WsStore) => (ws.send as ReturnType<typeof vi.fn>).mock.calls.map(([m]) => m)
  const reports = (ws: WsStore) =>
    sent(ws)
      .filter((m) => m.type === 'voice.tts.played')
      .map((m) => `${m.utterance}${m.index} ${m.outcome}`)

  it('schedules the chunks of a reply back to back on the audio clock', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    for (const i of [0, 1, 2]) speechClip(ws, 'gapless-', i, i === 2)
    await tick()

    expect(schedule.map((s) => s.name)).toEqual(['gapless-0', 'gapless-1', 'gapless-2'])
    expect(schedule[1].at).toBe(schedule[0].endsAt)
    expect(schedule[2].at).toBe(schedule[1].endsAt)
    await settle()
    cleanup()
  })

  it('reports each clip with voice.tts.played once it has played out', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    speechClip(ws, 'ended-', 0)
    speechClip(ws, 'ended-', 1, true)
    await tick()
    expect(reports(ws)).toEqual([])
    await settle()

    expect(sent(ws).filter((m) => m.type === 'voice.tts.played')).toEqual([
      { type: 'voice.tts.played', utterance: 'ended-', index: 0, outcome: 'ended' },
      { type: 'voice.tts.played', utterance: 'ended-', index: 1, outcome: 'ended' }
    ])
    cleanup()
  })

  it('reports an undecodable clip as ended and plays on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    speechClip(ws, 'broken', 0)
    ws.fire('voice.tts.audio', {
      kind: 'summary',
      utterance: 'broken',
      audio: Buffer.from('fine').toString('base64'),
      chunk: { index: 1, done: true }
    })
    await settle()

    expect(start.mock.calls).toEqual([['fine']])
    expect(reports(ws)).toEqual(['broken0 ended', 'broken1 ended'])
    cleanup()
    vi.restoreAllMocks()
  })

  it('reports clips cut by voice.tts.stop as stopped, late ones included', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    speechClip(ws, 'cut-', 0)
    speechClip(ws, 'cut-', 1)
    await tick()

    ws.fire('voice.tts.stop', { type: 'voice.tts.stop' })
    speechClip(ws, 'cut-', 2, true)
    await settle()

    expect(reports(ws)).toEqual(['cut-0 stopped', 'cut-1 stopped', 'cut-2 stopped'])
    expect(start.mock.calls).toEqual([['cut-0']])
    cleanup()
  })

  it('stops and drops everything on a forwarded mute, and plays what follows an unmute', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    speechClip(ws, 'muted-', 0)
    speechClip(ws, 'muted-', 1)
    await tick()

    ws.fire('voice.tts.mute', { type: 'voice.tts.mute', muted: true })
    expect(isTtsPlaying()).toBe(false)
    expect(reports(ws)).toEqual(['muted-0 stopped', 'muted-1 stopped'])

    ws.fire('voice.tts.mute', { type: 'voice.tts.mute', muted: false })
    await settle()
    expect(start.mock.calls).toEqual([['muted-0']]) // no backlog

    speechClip(ws, 'unmuted-', 0, true)
    await settle()
    expect(start.mock.calls).toEqual([['muted-0'], ['unmuted-0']])
    cleanup()
  })

  it('asks the server to stop before it reports the cut clips', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    speechClip(ws, 'order-', 0)
    await tick()

    stopSpeechHere(ws)

    expect(
      sent(ws)
        .filter((m) => m.type.startsWith('voice.tts.'))
        .map((m) => m.type)
    ).toEqual(['voice.tts.stop', 'voice.tts.played'])
    cleanup()
  })

  it('sends no report for audio that is no queued job’s clip', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    ws.fire('voice.tts.audio', { threadId: 't1', kind: 'summary', audio: Buffer.from('old').toString('base64') })
    playBase64Audio(Buffer.from('local').toString('base64'))
    await settle()

    expect(start.mock.calls.filter(([n]) => n !== 'cue')).toEqual([['old'], ['local']])
    expect(reports(ws)).toEqual([])
    cleanup()
  })

  const b64 = (s: string) => Buffer.from(s).toString('base64')
  const played = () => start.mock.calls.map(([name]) => name)
  const settle = () => new Promise((resolve) => setTimeout(resolve, 1500))

  it('plays two overlapping replies one after the other, with the cue between, by utterance id', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    const chunk = (utterance: string, index: number, total: number, text: string) =>
      ws.fire('voice.tts.audio', {
        threadId: utterance === 'A' ? 't1' : 't2',
        kind: 'summary',
        utterance,
        audio: b64(text),
        chunk: { index, total, done: index === total - 1 }
      })
    chunk('A', 0, 2, 'A0')
    chunk('B', 0, 2, 'B0')
    chunk('A', 1, 2, 'A1')
    chunk('B', 1, 2, 'B1')
    expect(isTtsPlaying()).toBe(true)
    await settle()

    expect(played()).toEqual(['A0', 'A1', 'cue', 'cue', 'B0', 'B1'])
    expect(isTtsPlaying()).toBe(false)
    cleanup()
  })

  it('groups chunks by thread and kind when an older server sends no utterance id', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    const chunk = (threadId: string, index: number, text: string) =>
      ws.fire('voice.tts.audio', {
        threadId,
        kind: 'summary',
        audio: b64(text),
        chunk: { index, total: 2, done: index === 1 }
      })
    chunk('t1', 0, 'A0')
    chunk('t2', 0, 'B0')
    chunk('t1', 1, 'A1')
    chunk('t2', 1, 'B1')
    await settle()

    expect(played().filter((p) => p !== 'cue')).toEqual(['A0', 'A1', 'B0', 'B1'])
    cleanup()
  })

  it('stops at once and drops the queue and late chunks on voice.tts.stop', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    const chunk = (utterance: string, index: number, text: string) =>
      ws.fire('voice.tts.audio', {
        threadId: 't1',
        kind: 'summary',
        utterance,
        audio: b64(text),
        chunk: { index, total: 2, done: index === 1 }
      })
    // Ids unused by the tests above: the player keeps finished replies for the module's life.
    chunk('stop-A', 0, 'A0')
    chunk('stop-B', 0, 'B0')
    await tick()
    expect(isTtsPlaying()).toBe(true)

    ws.fire('voice.tts.stop', { type: 'voice.tts.stop' })
    expect(isTtsPlaying()).toBe(false)
    chunk('stop-A', 1, 'A1')
    chunk('stop-B', 1, 'B1')
    await settle()

    expect(played()).toEqual(['A0'])
    cleanup()
  })

  it('stopSpeechHere stops local playback at once and asks the server to stop the device name', async () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    ws.fire('voice.tts.audio', { threadId: 't1', kind: 'summary', utterance: 'here-A', audio: b64('A0') })
    ws.fire('voice.tts.audio', { threadId: 't1', kind: 'summary', utterance: 'here-B', audio: b64('B0') })
    await tick()
    expect(isTtsPlaying()).toBe(true)

    stopSpeechHere(ws)

    expect(isTtsPlaying()).toBe(false)
    expect(ws.send).toHaveBeenCalledWith({ type: 'voice.tts.stop' })
    await settle()
    expect(played()).toEqual(['A0'])
    cleanup()
  })

  it('stays silent for the text-only copy sent to the other tabs', () => {
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)

    ws.fire('voice.tts.audio', { threadId: 't4', kind: 'ack', text: 'No audio here' })

    expect(isTtsPlaying()).toBe(false)
    expect(start).not.toHaveBeenCalled()
    cleanup()
  })
})

describe('tts-player — activity reports', () => {
  const sentActive = (ws: WsStore) =>
    (ws.send as ReturnType<typeof vi.fn>).mock.calls.filter(([m]) => m.type === 'ws.active').length

  it('reports a focused tab as active on start, on focus and on reconnect, but not while unfocused', () => {
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    expect(sentActive(ws)).toBe(1)

    window.dispatchEvent(new Event('focus'))
    ws.fire('ws.reconnected', {})
    expect(sentActive(ws)).toBe(3)

    focused.mockReturnValue(false)
    window.dispatchEvent(new Event('focus'))
    expect(sentActive(ws)).toBe(3)

    cleanup()
    focused.mockRestore()
  })

  it('throttles reports from repeated input', () => {
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const ws = createMockWsStore()
    const cleanup = initTtsPlayer(ws)
    for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('keydown'))
    expect(sentActive(ws)).toBe(1) // the start report covers the burst

    cleanup()
    focused.mockRestore()
  })

  it('sends no report before the user has interacted with the page, or while disconnected', () => {
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    const activation = { hasBeenActive: false }
    Object.defineProperty(navigator, 'userActivation', { value: activation, configurable: true })
    const ws = createMockWsStore()
    const connected = vi.spyOn(ws, 'connected').mockReturnValue(true)
    const cleanup = initTtsPlayer(ws)
    window.dispatchEvent(new Event('focus'))
    expect(sentActive(ws)).toBe(0) // a fresh reload: autoplay keeps its audio suspended

    activation.hasBeenActive = true
    connected.mockReturnValue(false)
    window.dispatchEvent(new Event('focus'))
    expect(sentActive(ws)).toBe(0) // a queued report would arrive stale

    connected.mockReturnValue(true)
    window.dispatchEvent(new Event('focus'))
    expect(sentActive(ws)).toBe(1)

    cleanup()
    focused.mockRestore()
    Reflect.deleteProperty(navigator, 'userActivation')
  })
})
