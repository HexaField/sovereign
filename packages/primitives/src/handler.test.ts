import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'events'
import { createWsHandler } from './handler.js'
import type { WsLike } from './handler.js'
import type { EventBus, BusEvent } from '@sovereign/core'

function mockBus(): EventBus & { events: BusEvent[] } {
  const events: BusEvent[] = []
  return {
    events,
    emit: (e: BusEvent) => {
      events.push(e)
    },
    on: () => () => {},
    once: () => () => {},
    replay: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
    history: () => []
  }
}

function mockWs(): WsLike & EventEmitter & { sent: unknown[] } {
  const ee = new EventEmitter() as EventEmitter & WsLike & { sent: unknown[] }
  ee.sent = []
  ee.send = (data: string | Buffer) => {
    ee.sent.push(data)
  }
  ee.close = () => {}
  return ee
}

function lastSent(ws: ReturnType<typeof mockWs>): unknown {
  return JSON.parse(ws.sent[ws.sent.length - 1] as string)
}

describe('WsHandler', () => {
  describe('channel registration', () => {
    it('registers a channel with server and client message types', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('files', { serverMessages: ['file.changed'], clientMessages: ['file.watch'] })
      expect(handler.getChannels()).toContain('files')
    })

    it('rejects duplicate channel registration', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('files', { serverMessages: [], clientMessages: [] })
      expect(() => handler.registerChannel('files', { serverMessages: [], clientMessages: [] })).toThrow()
    })

    it('lists registered channels', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('a', { serverMessages: [], clientMessages: [] })
      handler.registerChannel('b', { serverMessages: [], clientMessages: [] })
      expect(handler.getChannels()).toEqual(['a', 'b'])
    })
  })

  describe('connection', () => {
    it('emits ws.connected on bus with device ID', () => {
      const bus = mockBus()
      const handler = createWsHandler(bus)
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'device-1')
      expect(
        bus.events.some((e) => e.type === 'ws.connected' && (e.payload as { deviceId: string }).deviceId === 'device-1')
      ).toBe(true)
    })
  })

  describe('subscribe/unsubscribe', () => {
    it('subscribes client to registered channel', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: ['status.update'], clientMessages: [] })
      handler.registerChannel('files', { serverMessages: ['file.changed'], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'subscribe', channels: ['files'] }))
      // broadcastToChannel should reach d1 for files
      handler.broadcastToChannel('files', { type: 'file.changed' })
      // Last sent should be the file.changed message
      expect(ws.sent.some((s) => JSON.parse(s as string).type === 'file.changed')).toBe(true)
    })

    it('rejects subscribe to unregistered channel', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'subscribe', channels: ['nonexistent'] }))
      expect(lastSent(ws)).toEqual(expect.objectContaining({ type: 'error', code: 'UNKNOWN_CHANNEL' }))
    })

    it('unsubscribes client from channel', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: ['status.update'], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'unsubscribe', channels: ['status'] }))
      ws.sent = []
      handler.broadcastToChannel('status', { type: 'status.update' })
      expect(ws.sent).toHaveLength(0)
    })

    it('default subscription includes status channel', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: ['status.update'], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      handler.broadcastToChannel('status', { type: 'status.update' })
      expect(ws.sent.some((s) => JSON.parse(s as string).type === 'status.update')).toBe(true)
    })
  })

  describe('message routing', () => {
    it('routes message only to subscribed clients', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      handler.registerChannel('files', { serverMessages: ['file.changed'], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      ws1.emit('message', JSON.stringify({ type: 'subscribe', channels: ['files'] }))
      ws1.sent = []
      ws2.sent = []
      handler.broadcastToChannel('files', { type: 'file.changed' })
      expect(ws1.sent).toHaveLength(1)
      expect(ws2.sent).toHaveLength(0)
    })

    it('scopes messages by orgId', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      handler.registerChannel('files', { serverMessages: ['file.changed'], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      ws1.emit('message', JSON.stringify({ type: 'subscribe', channels: ['files'], scope: { orgId: 'org1' } }))
      ws2.emit('message', JSON.stringify({ type: 'subscribe', channels: ['files'], scope: { orgId: 'org2' } }))
      ws1.sent = []
      ws2.sent = []
      handler.broadcastToChannel('files', { type: 'file.changed' }, { orgId: 'org1' })
      expect(ws1.sent).toHaveLength(1)
      expect(ws2.sent).toHaveLength(0)
    })

    it('scopes messages by projectId', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      handler.registerChannel('files', { serverMessages: ['f'], clientMessages: [] })
      const ws1 = mockWs()
      handler.handleConnection(ws1, 'd1')
      ws1.emit('message', JSON.stringify({ type: 'subscribe', channels: ['files'], scope: { projectId: 'p1' } }))
      ws1.sent = []
      handler.broadcastToChannel('files', { type: 'f' }, { projectId: 'p2' })
      expect(ws1.sent).toHaveLength(0)
    })

    it('scopes messages by sessionId', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      handler.registerChannel('term', { serverMessages: ['t'], clientMessages: [] })
      const ws1 = mockWs()
      handler.handleConnection(ws1, 'd1')
      ws1.emit('message', JSON.stringify({ type: 'subscribe', channels: ['term'], scope: { sessionId: 's1' } }))
      ws1.sent = []
      handler.broadcastToChannel('term', { type: 't' }, { sessionId: 's1' })
      expect(ws1.sent).toHaveLength(1)
    })
  })

  describe('built-in messages', () => {
    it('responds to ping with pong', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ping' }))
      expect(lastSent(ws)).toEqual(expect.objectContaining({ type: 'pong' }))
    })

    it('sends error messages with code and message', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', 'not json{{{')
      expect(lastSent(ws)).toEqual(expect.objectContaining({ type: 'error', code: 'PARSE_ERROR' }))
    })

    it('sends ack for messages with ackId', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: ['do.thing'] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'do.thing', ackId: 'abc123' }))
      expect(
        ws.sent.some((s) => {
          const m = JSON.parse(s as string)
          return m.type === 'ack' && m.ackId === 'abc123'
        })
      ).toBe(true)
    })
  })

  describe('client message validation', () => {
    it('rejects client message with unregistered type', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'unknown.type' }))
      expect(lastSent(ws)).toEqual(expect.objectContaining({ type: 'error', code: 'UNKNOWN_TYPE' }))
    })

    it('routes valid client message to channel onMessage handler', () => {
      const onMessage = vi.fn()
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: ['status.request'], onMessage })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'status.request', data: 'hi' }))
      expect(onMessage).toHaveBeenCalledWith(
        'status.request',
        expect.objectContaining({ type: 'status.request' }),
        'd1'
      )
    })
  })

  describe('disconnect', () => {
    it('cleans up subscriptions on disconnect', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('close')
      expect(handler.getConnectedDevices()).not.toContain('d1')
    })

    it('invokes channel onDisconnect callbacks', () => {
      const onDisconnect = vi.fn()
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [], onDisconnect })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('close')
      expect(onDisconnect).toHaveBeenCalledWith('d1')
    })

    it('emits ws.disconnected on bus with device ID', () => {
      const bus = mockBus()
      const handler = createWsHandler(bus)
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('close')
      expect(
        bus.events.some((e) => e.type === 'ws.disconnected' && (e.payload as { deviceId: string }).deviceId === 'd1')
      ).toBe(true)
    })
  })

  describe('device names', () => {
    it('returns undefined for a device that never announced a name', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      expect(handler.getDeviceName('d1')).toBeUndefined()
    })

    it('stores the name from a ws.device-name message', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      expect(handler.getDeviceName('d1')).toBe('Alex Phone')
    })

    it('trims whitespace from an announced name', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: '  Alex Phone  ' }))
      expect(handler.getDeviceName('d1')).toBe('Alex Phone')
    })

    it('ignores a blank or missing name', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: '   ' }))
      expect(handler.getDeviceName('d1')).toBeUndefined()
      ws.emit('message', JSON.stringify({ type: 'ws.device-name' }))
      expect(handler.getDeviceName('d1')).toBeUndefined()
    })

    it('tells every channel each time a connection names itself, and not for a blank name', () => {
      const handler = createWsHandler(mockBus())
      const heard: string[] = []
      for (const channel of ['a', 'b']) {
        handler.registerChannel(channel, {
          serverMessages: [],
          clientMessages: [],
          onDeviceName: (id) => heard.push(`${channel} ${id} ${handler.getDeviceName(id)}`)
        })
      }
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      for (const deviceName of ['Alex Phone', '   ', undefined, 'Alex Phone']) {
        ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName }))
      }
      expect(heard).toEqual(['a d1 Alex Phone', 'b d1 Alex Phone', 'a d1 Alex Phone', 'b d1 Alex Phone'])
    })

    it('does not treat ws.device-name as an unknown channel type', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      expect(ws.sent.some((s) => JSON.parse(s as string).type === 'error')).toBe(false)
    })

    it('keeps device names independent per connection', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      ws1.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      ws2.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Desktop' }))
      expect(handler.getDeviceName('d1')).toBe('Alex Phone')
      expect(handler.getDeviceName('d2')).toBe('Alex Desktop')
    })

    it('clears the device name on disconnect', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      ws.emit('close')
      expect(handler.getDeviceName('d1')).toBeUndefined()
    })
  })

  describe('broadcast', () => {
    it('broadcasts message to all connected clients', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      handler.broadcast({ type: 'announcement' })
      expect(ws1.sent).toHaveLength(1)
      expect(ws2.sent).toHaveLength(1)
    })

    it('broadcastToChannel sends only to channel subscribers', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: ['s'], clientMessages: [] })
      handler.registerChannel('files', { serverMessages: ['f'], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      ws1.emit('message', JSON.stringify({ type: 'subscribe', channels: ['files'] }))
      ws1.sent = []
      ws2.sent = []
      handler.broadcastToChannel('files', { type: 'f' })
      expect(ws1.sent).toHaveLength(1)
      expect(ws2.sent).toHaveLength(0)
    })

    it('sendTo sends to specific device', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      handler.sendTo('d1', { type: 'hello' })
      expect(ws1.sent).toHaveLength(1)
      expect(ws2.sent).toHaveLength(0)
    })
  })

  describe('sendToDeviceName', () => {
    it('sends to every connection announced under the given name', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      ws1.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      ws2.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      handler.sendToDeviceName('Alex Phone', { type: 'voice.tts.audio' })
      expect(ws1.sent.some((s) => JSON.parse(s as string).type === 'voice.tts.audio')).toBe(true)
      expect(ws2.sent.some((s) => JSON.parse(s as string).type === 'voice.tts.audio')).toBe(true)
    })

    it('skips a connection announced under a different name', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      ws1.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      ws2.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Desktop' }))
      handler.sendToDeviceName('Alex Phone', { type: 'voice.tts.audio' })
      expect(ws1.sent.some((s) => JSON.parse(s as string).type === 'voice.tts.audio')).toBe(true)
      expect(ws2.sent).toHaveLength(0)
    })

    it('reaches no connection when nothing announces the given name', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws1 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.sendToDeviceName('Nobody', { type: 'voice.tts.audio' })
      expect(ws1.sent).toHaveLength(0)
    })

    // The regression this method fixes: a page refresh mints a fresh
    // deviceId for the same physical device. sendTo(oldDeviceId, ...) then
    // reaches nothing, but sendToDeviceName still finds the tab because the
    // client re-announces the same name on the new connection.
    it('reaches a tab after it reconnects with a fresh deviceId under the same name', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const wsOld = mockWs()
      handler.handleConnection(wsOld, 'd1')
      wsOld.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))

      // Page refresh: the old connection drops, a new one opens with a new deviceId
      wsOld.emit('close')
      const wsNew = mockWs()
      handler.handleConnection(wsNew, 'd2')
      wsNew.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))

      handler.sendToDeviceName('Alex Phone', { type: 'voice.tts.audio' })
      expect(wsNew.sent.some((s) => JSON.parse(s as string).type === 'voice.tts.audio')).toBe(true)

      // sendTo against the stale deviceId no longer reaches anything —
      // confirms the bug sendToDeviceName exists to route around.
      const before = wsNew.sent.length
      handler.sendTo('d1', { type: 'stale' })
      expect(wsNew.sent.length).toBe(before)
    })
  })

  describe('sendSpeechToDeviceName', () => {
    const BROWSER = { userAgent: 'Mozilla/5.0 (Macintosh) Brave' }
    const NODE = { userAgent: 'Python/3.14 websockets/15.0' }
    const MSG = { type: 'voice.tts.audio', text: 'hi', audio: 'UklGRg==' }

    /** One connection per [deviceId, info], all announced as 'Mac'. */
    function setup(...conns: Array<[string, { userAgent?: string } | undefined]>) {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const sockets = new Map<string, ReturnType<typeof mockWs>>()
      for (const [id, info] of conns) {
        const ws = mockWs()
        handler.handleConnection(ws, id, info)
        ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Mac' }))
        sockets.set(id, ws)
      }
      const audioAt = () =>
        [...sockets].filter(([, ws]) => ws.sent.some((s) => JSON.parse(s as string).audio)).map(([id]) => id)
      const replyAt = () =>
        [...sockets]
          .filter(([, ws]) => ws.sent.some((s) => JSON.parse(s as string).type === 'voice.tts.audio'))
          .map(([id]) => id)
      return { handler, sockets, audioAt, replyAt }
    }

    it('gives the audio to one tab and the text-only reply to the others', () => {
      const { handler, audioAt, replyAt } = setup(['t1', BROWSER], ['t2', BROWSER], ['t3', BROWSER])
      expect(handler.sendSpeechToDeviceName('Mac', MSG)).toBe('t3') // newest, none active
      expect(audioAt()).toEqual(['t3'])
      expect(replyAt()).toEqual(['t1', 't2', 't3'])
    })

    it('picks the tab the user touched last, over a newer idle tab', () => {
      const { handler, sockets, audioAt } = setup(['t1', BROWSER], ['t2', BROWSER])
      sockets.get('t1')!.emit('message', JSON.stringify({ type: 'ws.active' }))
      expect(handler.sendSpeechToDeviceName('Mac', MSG)).toBe('t1')
      expect(audioAt()).toEqual(['t1'])
    })

    it('picks a voice client over browser tabs, by User-Agent or by its own announcement', () => {
      const ua = setup(['tab', BROWSER], ['node', NODE])
      ua.sockets.get('tab')!.emit('message', JSON.stringify({ type: 'ws.active' }))
      expect(ua.handler.sendSpeechToDeviceName('Mac', MSG)).toBe('node')

      const announced = setup(['node', undefined], ['tab', BROWSER])
      announced.sockets
        .get('node')!
        .emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Mac', client: 'voice-node' }))
      expect(announced.handler.sendSpeechToDeviceName('Mac', MSG)).toBe('node')
    })

    it('keeps a reply on the connection that spoke its last clip, over a voice client and the origin', () => {
      const { handler, audioAt } = setup(['t1', BROWSER], ['t2', BROWSER], ['node', NODE])
      expect(handler.sendSpeechToDeviceName('Mac', MSG, { current: 't1', origin: 't2' })).toBe('t1')
      expect(audioAt()).toEqual(['t1'])
    })

    it('picks a voice client over the connection that asked for the reply', () => {
      const { handler, sockets, audioAt } = setup(['node', NODE], ['tab', BROWSER])
      sockets.get('tab')!.emit('message', JSON.stringify({ type: 'ws.active' }))
      expect(handler.sendSpeechToDeviceName('Mac', MSG, { origin: 'tab' })).toBe('node')
      expect(audioAt()).toEqual(['node'])
    })

    it('prefers the origin over a tab touched later, once no voice client is there', () => {
      const { handler, sockets } = setup(['t1', BROWSER], ['t2', BROWSER], ['node', NODE])
      sockets.get('t2')!.emit('message', JSON.stringify({ type: 'ws.active' }))
      sockets.get('node')!.emit('close')
      expect(handler.sendSpeechToDeviceName('Mac', MSG, { origin: 't1' })).toBe('t1')
    })

    it('elects again, in the same order, when the hinted connections are gone', () => {
      const { handler, sockets } = setup(['t1', BROWSER], ['t2', BROWSER], ['t3', BROWSER], ['t4', BROWSER])
      sockets.get('t3')!.emit('message', JSON.stringify({ type: 'ws.active' }))
      const hints = { current: 't1', origin: 't2' }
      expect(handler.sendSpeechToDeviceName('Mac', MSG, hints)).toBe('t1')
      sockets.get('t1')!.emit('close')
      expect(handler.sendSpeechToDeviceName('Mac', MSG, hints)).toBe('t2')
      sockets.get('t2')!.emit('close')
      expect(handler.sendSpeechToDeviceName('Mac', MSG, hints)).toBe('t3') // touched last
      sockets.get('t3')!.emit('close')
      expect(handler.sendSpeechToDeviceName('Mac', MSG, hints)).toBe('t4')
      expect(handler.sendSpeechToDeviceName('Nobody', MSG)).toBeUndefined()
    })

    it('trusts a voice client that announces itself, whatever its User-Agent', () => {
      const { handler, sockets } = setup(['tab', BROWSER], ['app', BROWSER])
      sockets.get('tab')!.emit('message', JSON.stringify({ type: 'ws.active' }))
      sockets
        .get('app')!
        .emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Mac', client: 'voice-node' }))
      expect(handler.sendSpeechToDeviceName('Mac', MSG)).toBe('app')
    })
  })

  describe('getLastActiveDeviceName', () => {
    function connect(handler: ReturnType<typeof createWsHandler>, id: string, name?: string) {
      const ws = mockWs()
      handler.handleConnection(ws, id, { userAgent: 'Mozilla/5.0' })
      if (name) ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: name }))
      return ws
    }
    const active = (ws: ReturnType<typeof mockWs>) => ws.emit('message', JSON.stringify({ type: 'ws.active' }))

    it('is undefined until a named connection reports activity', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      connect(handler, 'a', 'Alex Phone')
      active(connect(handler, 'anon'))
      expect(handler.getLastActiveDeviceName()).toBeUndefined()
    })

    it('follows the user to the device that reported activity last', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const phone = connect(handler, 'a', 'Alex Phone')
      const desktop = connect(handler, 'b', 'Alex Desktop')
      active(phone)
      expect(handler.getLastActiveDeviceName()).toBe('Alex Phone')
      active(desktop)
      expect(handler.getLastActiveDeviceName()).toBe('Alex Desktop')
      active(phone)
      expect(handler.getLastActiveDeviceName()).toBe('Alex Phone')
    })

    it('keeps a device after its connection closes', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const desktop = connect(handler, 'b', 'Alex Desktop')
      const phone = connect(handler, 'a', 'Alex Phone')
      active(desktop)
      active(phone)
      phone.emit('close')
      expect(handler.getLastActiveDeviceName()).toBe('Alex Phone')
    })

    it('counts activity a tab reported before it named itself', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      active(connect(handler, 'a', 'Alex Phone'))
      const tab = connect(handler, 'b')
      active(tab)
      tab.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Desktop' }))
      expect(handler.getLastActiveDeviceName()).toBe('Alex Desktop')
    })
  })

  describe('isDeviceNameConnected', () => {
    it('returns true when a named device has an active connection', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      expect(handler.isDeviceNameConnected('Alex Phone')).toBe(true)
    })

    it('returns false when no connection carries that name', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      expect(handler.isDeviceNameConnected('Alex Desktop')).toBe(false)
    })

    it('returns false after the named device disconnects', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws = mockWs()
      handler.handleConnection(ws, 'd1')
      ws.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      ws.emit('close')
      expect(handler.isDeviceNameConnected('Alex Phone')).toBe(false)
    })

    it('returns true when at least one of several tabs under the same name remains connected', () => {
      const handler = createWsHandler(mockBus())
      handler.registerChannel('status', { serverMessages: [], clientMessages: [] })
      const ws1 = mockWs()
      const ws2 = mockWs()
      handler.handleConnection(ws1, 'd1')
      handler.handleConnection(ws2, 'd2')
      ws1.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))
      ws2.emit('message', JSON.stringify({ type: 'ws.device-name', deviceName: 'Alex Phone' }))

      ws1.emit('close')
      // d2 still connected under the same name
      expect(handler.isDeviceNameConnected('Alex Phone')).toBe(true)
    })
  })
})
