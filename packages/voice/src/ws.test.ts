import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { WsChannelOptions } from '@sovereign/core'
import { EventEmitter } from 'events'
import { createWsHandler } from '@sovereign/primitives'
import { registerVoiceStreamChannel } from './ws.js'
import { createSpeechScheduler } from './speech-scheduler.js'

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

function setup(transcribeUrl = () => 'http://stt/transcribe') {
  let channel: WsChannelOptions | undefined
  const log: string[] = []
  const captures: string[] = []
  // What reached the device's players and its speech queue, in order.
  const speechLog: string[] = []
  const muted = new Set<string>()
  const speech = {
    played: vi.fn((name: string, r: { utterance: string; index: number; outcome: string }) => {
      speechLog.push(`queue ${name} played ${r.utterance} ${r.index} ${r.outcome}`)
    }),
    stop: vi.fn((name: string) => void speechLog.push(`queue ${name} stop`)),
    mute: vi.fn((name: string, on: boolean) => {
      if (on) muted.add(name)
      else muted.delete(name)
      speechLog.push(`queue ${name} mute ${on}`)
    }),
    isMuted: (name: string) => muted.has(name),
    capture: vi.fn((name: string, active: boolean) => void speechLog.push(`queue ${name} capture ${active}`))
  }
  const ws = {
    registerChannel: (_name: string, options: WsChannelOptions) => {
      channel = options
    },
    sendTo: vi.fn(),
    sendToDeviceName: vi.fn((name: string, msg: Record<string, unknown>) => {
      if (msg.type === 'voice-stream.capture') captures.push(`${name} ${msg.active ? 'on' : 'off'}`)
      else if (String(msg.type).startsWith('voice.tts.')) speechLog.push(`players ${name} ${JSON.stringify(msg)}`)
      else log.push(`draft ${name} ${msg.threadId} "${msg.text}"${msg.done ? ' done' : ''}`)
    }),
    getDeviceName: (id: string) => (id === 'node' || id === 'mac-tab' ? 'Mac' : undefined)
  }
  const presence = {
    threadId: () => 'presence-thread',
    send: vi.fn(async (text: string) => {
      log.push(`send "${text}"`)
      return { delivered: true }
    })
  }
  registerVoiceStreamChannel({ ws, transcribeUrl, presence, speech })
  const send = (type: string, payload: Record<string, unknown> = {}, from = 'node') =>
    channel!.onMessage!(type, { type, ...payload }, from)
  const disconnect = (from = 'node') => channel!.onDisconnect!(from)
  return { ws, presence, log, captures, speech, speechLog, channel: () => channel!, send, disconnect }
}

const pcmSeconds = (s: number) => Buffer.alloc(Math.round(s * 16000) * 2, 1).toString('base64')

describe('voice-stream channel — deliver: presence', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockFetch.mockReset()
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ text: 'hello there' })))
  })
  afterEach(() => vi.useRealTimers())

  it('shows the live text as a draft in the presence thread, then sends the final text there', async () => {
    const { log, presence, send } = setup()
    send('voice-stream.start', { format: 'pcm16', sampleRate: 16000, deliver: 'presence' })
    send('voice-stream.chunk', { audio: pcmSeconds(1) })
    await vi.advanceTimersByTimeAsync(1600)
    send('voice-stream.stop')
    await vi.runAllTimersAsync()

    expect(log).toEqual([
      'draft Mac presence-thread ""',
      'draft Mac presence-thread "hello there"',
      'send "hello there"',
      'draft Mac presence-thread "" done'
    ])
    expect(presence.send).toHaveBeenCalledWith('hello there', { deviceId: 'node', deviceName: 'Mac' })
  })

  it('sends each new stream to the STT endpoint configured when it starts', async () => {
    let url = 'http://whisper/transcribe'
    const { send } = setup(() => url)
    const speak = async () => {
      send('voice-stream.start', { format: 'pcm16', sampleRate: 16000, deliver: 'presence' })
      send('voice-stream.chunk', { audio: pcmSeconds(1) })
      send('voice-stream.stop')
      await vi.runAllTimersAsync()
    }
    await speak()
    url = 'http://parakeet/transcribe'
    mockFetch.mockClear()
    await speak()
    expect(mockFetch.mock.calls.map((c) => String(c[0]))).toEqual(['http://parakeet/transcribe'])
  })

  it('sends nothing for silence, and still clears the draft', async () => {
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ text: '' })))
    const { log, presence, send } = setup()
    send('voice-stream.start', { format: 'pcm16', deliver: 'presence' })
    send('voice-stream.chunk', { audio: pcmSeconds(1) })
    send('voice-stream.stop')
    await vi.runAllTimersAsync()

    expect(presence.send).not.toHaveBeenCalled()
    expect(log[log.length - 1]).toBe('draft Mac presence-thread "" done')
  })

  it('keeps a new stream’s draft when the previous stop’s send resolves after the new start', async () => {
    const { log, presence, send } = setup()
    let release!: () => void
    presence.send.mockImplementationOnce(async (text: string) => {
      await new Promise<void>((r) => (release = r))
      log.push(`send "${text}"`)
      return { delivered: true }
    })
    send('voice-stream.start', { format: 'pcm16', deliver: 'presence' })
    send('voice-stream.chunk', { audio: pcmSeconds(1) })
    send('voice-stream.stop')
    await vi.advanceTimersByTimeAsync(0) // final pass done, send pending

    send('voice-stream.start', { format: 'pcm16', deliver: 'presence' })
    send('voice-stream.chunk', { audio: pcmSeconds(1) })
    release()
    await vi.advanceTimersByTimeAsync(1600)

    expect(log).toEqual([
      'draft Mac presence-thread ""',
      'draft Mac presence-thread ""',
      'send "hello there"',
      'draft Mac presence-thread "hello there"'
    ])
  })

  it('sends one device’s messages in the order spoken, however long each takes to transcribe', async () => {
    // Longer audio transcribes slower: the first message would otherwise land second.
    mockFetch.mockImplementation(async (_url: string, init: { body: FormData }) => {
      const bytes = (init.body.get('file') as Blob).size
      await new Promise((r) => setTimeout(r, bytes > 40_000 ? 5000 : 10))
      return new Response(JSON.stringify({ text: bytes > 40_000 ? 'first' : 'second' }))
    })
    const { presence, send } = setup()
    send('voice-stream.start', { format: 'pcm16', deliver: 'presence' })
    send('voice-stream.chunk', { audio: pcmSeconds(2) })
    send('voice-stream.stop')
    send('voice-stream.start', { format: 'pcm16', deliver: 'presence' })
    send('voice-stream.chunk', { audio: pcmSeconds(1) })
    send('voice-stream.stop')
    await vi.runAllTimersAsync()

    expect(presence.send.mock.calls.map((c) => c[0])).toEqual(['first', 'second'])
  })

  it('clears the draft once when the node disconnects while its message sends', async () => {
    const { log, send, disconnect } = setup()
    send('voice-stream.start', { format: 'pcm16', deliver: 'presence' })
    send('voice-stream.chunk', { audio: pcmSeconds(1) })
    send('voice-stream.stop')
    disconnect()
    await vi.runAllTimersAsync()

    expect(log.filter((l) => l.endsWith('done'))).toHaveLength(1)
    expect(log).toContain('send "hello there"')
  })

  it('leaves a browser stream alone: transcripts to the sender only, no draft, no send', async () => {
    const { ws, presence, send } = setup()
    send('voice-stream.start', {}, 'tab')
    send('voice-stream.chunk', { audio: Buffer.alloc(3000).toString('base64') }, 'tab')
    send('voice-stream.stop', {}, 'tab')
    await vi.runAllTimersAsync()

    expect(ws.sendTo).toHaveBeenCalledWith('tab', { type: 'voice-stream.transcript', text: 'hello there', final: true })
    expect(ws.sendToDeviceName).not.toHaveBeenCalled()
    expect(presence.send).not.toHaveBeenCalled()
  })
})

describe('voice-stream channel — capture on a device name', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockFetch.mockReset()
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ text: 'hello there' })))
  })
  afterEach(() => vi.useRealTimers())

  it('tells the device name a capture is on from start to stop, so its speaker holds speech', async () => {
    const { captures, send } = setup()
    send('voice-stream.start', {}, 'mac-tab')
    expect(captures).toEqual(['Mac on'])
    send('voice-stream.stop', {}, 'mac-tab')
    await vi.runAllTimersAsync()
    expect(captures).toEqual(['Mac on', 'Mac off'])
  })

  it('stays on while another connection under the name still captures', async () => {
    const { captures, send } = setup()
    send('voice-stream.start', {}, 'mac-tab')
    send('voice-stream.start', { format: 'pcm16', deliver: 'presence' }, 'node')
    send('voice-stream.stop', {}, 'mac-tab')
    expect(captures).toEqual(['Mac on', 'Mac on', 'Mac on'])
    send('voice-stream.stop', {}, 'node')
    await vi.runAllTimersAsync()
    expect(captures[captures.length - 1]).toBe('Mac off')
  })

  it('turns off when the capturing connection drops', () => {
    const { captures, send, disconnect } = setup()
    send('voice-stream.start', {}, 'mac-tab')
    disconnect('mac-tab')
    expect(captures).toEqual(['Mac on', 'Mac off'])
  })
})

describe('voice-stream channel — stop speech on a device name', () => {
  it('sends voice.tts.stop to every connection under the sender’s device name', () => {
    const { ws, send } = setup()
    send('voice.tts.stop', {}, 'mac-tab')
    expect(ws.sendToDeviceName).toHaveBeenCalledTimes(1)
    expect(ws.sendToDeviceName).toHaveBeenCalledWith('Mac', { type: 'voice.tts.stop' })
  })

  it('answers only the sender when it has announced no device name', () => {
    const { ws, send } = setup()
    send('voice.tts.stop', {}, 'tab')
    expect(ws.sendToDeviceName).not.toHaveBeenCalled()
    expect(ws.sendTo).toHaveBeenCalledWith('tab', { type: 'voice.tts.stop' })
  })
})

describe('voice-stream channel — the speech queue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockFetch.mockReset()
    mockFetch.mockImplementation(async () => new Response(JSON.stringify({ text: 'hello there' })))
  })
  afterEach(() => vi.useRealTimers())

  it('declares the client and server messages of the speech protocol', () => {
    const { channel } = setup()
    expect(channel().clientMessages).toEqual(
      expect.arrayContaining(['voice.tts.played', 'voice.tts.stop', 'voice.tts.mute'])
    )
    expect(channel().serverMessages).toEqual(expect.arrayContaining(['voice.tts.stop', 'voice.tts.mute']))
  })

  it('forwards a stop to the players, then skips the active job', () => {
    const { send, speechLog } = setup()
    send('voice.tts.stop', {}, 'mac-tab')
    expect(speechLog).toEqual(['players Mac {"type":"voice.tts.stop"}', 'queue Mac stop'])
  })

  it('sets the queue’s mute, then tells every player under the name, the sender too', () => {
    const { send, speechLog } = setup()
    send('voice.tts.mute', { muted: true }, 'mac-tab')
    send('voice.tts.mute', { muted: false }, 'node')
    expect(speechLog).toEqual([
      'queue Mac mute true',
      'players Mac {"type":"voice.tts.mute","muted":true}',
      'queue Mac mute false',
      'players Mac {"type":"voice.tts.mute","muted":false}'
    ])
  })

  it('tells a connection its device’s mute state each time it names itself', () => {
    const { send, ws, channel } = setup()
    channel().onDeviceName!('node')
    send('voice.tts.mute', { muted: true }, 'mac-tab')
    channel().onDeviceName!('node')
    channel().onDeviceName!('tab') // no name known: nothing to say
    expect(ws.sendTo.mock.calls).toEqual([
      ['node', { type: 'voice.tts.mute', muted: false }],
      ['node', { type: 'voice.tts.mute', muted: true }]
    ])
  })

  it('ignores a mute that does not say true or false', () => {
    const { send, speechLog } = setup()
    send('voice.tts.mute', {}, 'mac-tab')
    send('voice.tts.mute', { muted: 'yes' }, 'mac-tab')
    expect(speechLog).toEqual([])
  })

  it('does nothing with a mute from a connection with no device name: no queue, no one to tell', () => {
    const { send, ws, speech } = setup()
    send('voice.tts.mute', { muted: true }, 'tab')
    expect(ws.sendTo).not.toHaveBeenCalled()
    expect(ws.sendToDeviceName).not.toHaveBeenCalled()
    expect(speech.mute).not.toHaveBeenCalled()
  })

  it('passes a playback report to the queue of the sender’s device', () => {
    const { send, speech } = setup()
    send('voice.tts.played', { utterance: 'u1', index: 2, outcome: 'ended' }, 'mac-tab')
    send('voice.tts.played', { utterance: 'u1', index: 3, outcome: 'stopped' }, 'node')
    expect(speech.played.mock.calls).toEqual([
      ['Mac', { utterance: 'u1', index: 2, outcome: 'ended' }],
      ['Mac', { utterance: 'u1', index: 3, outcome: 'stopped' }]
    ])
  })

  it('ignores a malformed report and one from a connection with no device name', () => {
    const { send, speech } = setup()
    send('voice.tts.played', { index: 0, outcome: 'ended' }, 'mac-tab')
    send('voice.tts.played', { utterance: 'u1', index: '0', outcome: 'ended' }, 'mac-tab')
    send('voice.tts.played', { utterance: 'u1', index: -1, outcome: 'ended' }, 'mac-tab')
    send('voice.tts.played', { utterance: 'u1', index: 0, outcome: 'paused' }, 'mac-tab')
    send('voice.tts.played', { utterance: 'u1', index: 0, outcome: 'ended' }, 'tab')
    expect(speech.played).not.toHaveBeenCalled()
  })

  it('tells the queue while any connection under the name captures', async () => {
    const { send, disconnect, speech } = setup()
    send('voice-stream.start', {}, 'mac-tab')
    send('voice-stream.start', { format: 'pcm16', deliver: 'presence' }, 'node')
    send('voice-stream.stop', {}, 'node')
    disconnect('mac-tab')
    await vi.runAllTimersAsync()
    expect(speech.capture.mock.calls).toEqual([
      ['Mac', true],
      ['Mac', true],
      ['Mac', true],
      ['Mac', false]
    ])
  })

  it('answers a stream with an error, and captures nothing, when no STT is configured', () => {
    const { send, ws, speech, captures } = setup(() => '')
    send('voice-stream.start', {}, 'mac-tab')
    expect(ws.sendTo).toHaveBeenCalledWith('mac-tab', {
      type: 'voice-stream.error',
      message: 'No transcription service configured'
    })
    expect(speech.capture).not.toHaveBeenCalled()
    expect(captures).toEqual([])
  })
})

describe('speech protocol — through the real WS handler', () => {
  function connect() {
    const bus = { emit: () => {}, on: () => () => {}, once: () => () => {}, history: () => [] }
    const handler = createWsHandler(bus as never)
    const speech = { played: vi.fn(), stop: vi.fn(), mute: vi.fn(), isMuted: () => false, capture: vi.fn() }
    registerVoiceStreamChannel({ ws: handler, transcribeUrl: () => 'http://stt/transcribe', speech })
    const devices: Array<[string, string]> = [
      ['node', 'Mac'],
      ['tab-1', 'Mac'],
      ['tab-2', 'Mac'],
      ['phone', 'Phone']
    ]
    const conns = devices.map(([id, deviceName]) => {
      const sock = Object.assign(new EventEmitter(), { sent: [] as string[], close() {} })
      const send = (data: string) => void sock.sent.push(data)
      handler.handleConnection(Object.assign(sock, { send }) as never, id)
      sock.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName, deviceId: id }))
      sock.sent.length = 0
      return sock
    })
    const from = (index: number, msg: Record<string, unknown>) => conns[index].emit('message', JSON.stringify(msg))
    const received = (type: string) => conns.map((c) => c.sent.filter((s) => JSON.parse(s).type === type).length)
    return { conns, from, received, speech }
  }

  it('sends a stop to the voice node and every tab under the name, and no other device', () => {
    const { from, received, speech } = connect()
    from(1, { type: 'voice.tts.stop' })
    expect(received('voice.tts.stop')).toEqual([1, 1, 1, 0])
    expect(speech.stop.mock.calls).toEqual([['Mac']])
  })

  it('sends a mute to every connection under the name, the sender too', () => {
    const { from, received, speech } = connect()
    from(0, { type: 'voice.tts.mute', muted: true })
    expect(received('voice.tts.mute')).toEqual([1, 1, 1, 0])
    expect(speech.mute.mock.calls).toEqual([['Mac', true]])
  })

  it('routes a playback report to the queue without an error', () => {
    const { from, conns, speech } = connect()
    from(2, { type: 'voice.tts.played', utterance: 'u1', index: 0, outcome: 'ended' })
    expect(speech.played.mock.calls).toEqual([['Mac', { utterance: 'u1', index: 0, outcome: 'ended' }]])
    expect(conns[2].sent).toEqual([])
  })
})

describe('speech protocol — a stop and the next job', () => {
  /** The real queue behind the real WS handler: a voice node and a tab. */
  function queued() {
    const bus = { emit: () => {}, on: () => () => {}, once: () => () => {}, history: () => [] }
    const handler = createWsHandler(bus as never)
    let ids = 0
    const scheduler = createSpeechScheduler({
      newId: () => `u${++ids}`,
      text: async function* () {
        yield 'A reply.'
      },
      synthesize: async (_sentence, onChunk) => onChunk({ audio: 'clip', durationMs: 60_000, done: true }),
      send: (name, msg, hints) => handler.sendSpeechToDeviceName(name, { ...msg }, hints),
      isConnected: (name) => handler.isDeviceNameConnected(name),
      onTextReady: () => {},
      onSettled: () => {},
      onError: () => {}
    })
    registerVoiceStreamChannel({ ws: handler, transcribeUrl: () => '', speech: scheduler })
    const conns = ['node', 'tab'].map((id) => {
      const sock = Object.assign(new EventEmitter(), { sent: [] as string[], close() {} })
      const send = (data: string) => void sock.sent.push(data)
      handler.handleConnection(Object.assign(sock, { send }) as never, id)
      sock.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Mac', deviceId: id }))
      sock.sent.length = 0
      return sock
    })
    const from = (index: number, msg: Record<string, unknown>) => conns[index].emit('message', JSON.stringify(msg))
    const heard = (index: number) =>
      conns[index].sent
        .map((s) => JSON.parse(s))
        .filter((m) => String(m.type).startsWith('voice.tts.'))
        .map((m) => (m.type === 'voice.tts.audio' ? `audio ${m.utterance}` : m.type))
    const speak = () => scheduler.enqueue({ kind: 'summary', threadId: 't1', sourceText: 'source', deviceName: 'Mac' })
    /** A further connection under the name, and the mute states it has heard. */
    const join = (id: string) => {
      const sock = Object.assign(new EventEmitter(), { sent: [] as string[], close() {} })
      const send = (data: string) => void sock.sent.push(data)
      handler.handleConnection(Object.assign(sock, { send }) as never, id)
      sock.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Mac' }))
      return sock.sent.map((s) => JSON.parse(s))
    }
    return { scheduler, from, heard, speak, join }
  }
  const spoken = () => new Promise((resolve) => setTimeout(resolve, 20))

  it('tells a connection that joins later the queue’s mute state', () => {
    const { scheduler, from, join, speak } = queued()
    from(1, { type: 'voice.tts.mute', muted: true })
    expect(join('late')).toEqual([{ type: 'voice.tts.mute', muted: true }])
    expect(speak()).toBeUndefined()
    from(0, { type: 'voice.tts.mute', muted: false })
    expect(join('later')).toEqual([{ type: 'voice.tts.mute', muted: false }])
    scheduler.shutdown()
  })

  it('reaches every player ahead of the next job’s audio', async () => {
    const { scheduler, from, heard, speak } = queued()
    speak()
    speak()
    await spoken()

    from(0, { type: 'voice.tts.stop' })
    await spoken()

    for (const index of [0, 1]) expect(heard(index)).toEqual(['audio u1', 'voice.tts.stop', 'audio u2'])
    scheduler.shutdown()
  })

  it('stays ahead of it when the player’s stopped report arrives first', async () => {
    const { scheduler, from, heard, speak } = queued()
    speak()
    speak()
    await spoken()

    from(0, { type: 'voice.tts.played', utterance: 'u1', index: 0, outcome: 'stopped' })
    from(0, { type: 'voice.tts.stop' })
    await spoken()

    for (const index of [0, 1]) expect(heard(index)).toEqual(['audio u1', 'voice.tts.stop', 'audio u2'])
    scheduler.shutdown()
  })
})
