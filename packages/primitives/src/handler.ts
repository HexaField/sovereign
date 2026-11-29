// WebSocket Handler — connection management, channel registry

import type { EventBus } from '@sovereign/core'
import type { WsMessage, WsChannelOptions } from '@sovereign/core'
import { isWsMessage } from '@sovereign/core'
import { createSubscriptionTracker } from './subscriptions.js'
import { encodeBinaryFrame, createBinaryChannelRegistry } from './binary.js'

export interface WsHandler {
  registerChannel(name: string, options: WsChannelOptions): void
  handleConnection(ws: WsLike, deviceId: string, info?: ConnectionInfo): void
  broadcast(msg: WsMessage): void
  broadcastToChannel(channel: string, msg: WsMessage, scope?: Record<string, string>): void
  sendTo(deviceId: string, msg: WsMessage): void
  /** Send a message to every live connection announced under the given
   *  device name. Matches zero, one, or many deviceIds — several tabs on
   *  one physical device share a name but hold distinct connections. Use
   *  this for TTS audio: the name persists across a page refresh even
   *  though the refresh mints a fresh deviceId, so audio finds the right
   *  tab where a plain sendTo would miss it. */
  sendToDeviceName(name: string, msg: WsMessage): void
  /** Send speech audio to ONE connection under a device name, so several
   *  tabs (or a tab and a voice node) on one machine never all speak. The
   *  speaker is the first of these that is live under the name:
   *    1. `hints.current`, so a reply never moves mid-way;
   *    2. a dedicated voice client (voice node, Android app);
   *    3. `hints.origin`;
   *    4. the browser tab the user touched last (ws.active);
   *    5. the newest connection.
   *  The other connections under the name get the message without its `audio`,
   *  so their UI still sees the reply. Returns the speaker's deviceId, or
   *  undefined when nothing under the name is connected. */
  sendSpeechToDeviceName(name: string, msg: WsMessage, hints?: SpeakerHints): string | undefined
  sendBinary(channel: string, data: Buffer, scope?: Record<string, string>): void
  /** Send a binary frame to a single device on a named channel. Returns true
   *  if the device had an active connection, false otherwise. */
  sendBinaryTo(deviceId: string, channel: string, data: Buffer): boolean
  getConnectedDevices(): string[]
  getChannels(): string[]
  /** Friendly name for a device's connection, set via a ws.device-name
   *  message from that connection. Returns undefined when the device
   *  announced no name. */
  getDeviceName(deviceId: string): string | undefined
  /** Check whether any live WS connection exists for a given device name.
   *  Used by the push fallback to detect when TTS audio has nowhere to
   *  route via WebSocket and should fall back to a push notification. */
  isDeviceNameConnected(name: string): boolean
  /** The device name the user was last active on: the name of the
   *  connection that sent the newest `ws.active`. A name keeps its time
   *  after its connections close (a locked phone), so a reply sent there
   *  takes the offline path rather than a device the user left. Undefined
   *  until a named connection reports activity. */
  getLastActiveDeviceName(): string | undefined
}

/** What a speech sender knows about who should speak. */
export interface SpeakerHints {
  /** The connection that spoke the previous clip of the same reply. */
  current?: string
  /** The connection the reply was asked from. */
  origin?: string
}

export interface ConnectionInfo {
  /** The upgrade request's User-Agent: browsers send `Mozilla/…`. */
  userAgent?: string
}

export interface WsLike {
  send(data: string | Buffer): void
  close(): void
  on(event: string, handler: (...args: unknown[]) => void): void
}

export function createWsHandler(bus: EventBus): WsHandler {
  const channels = new Map<string, WsChannelOptions>()
  // Maps client message type -> channel name
  const clientTypeToChannel = new Map<string, string>()
  const connections = new Map<string, WsLike>()
  // Friendly device labels (e.g. "Alex Phone"), keyed by the same
  // connection deviceId as `connections`. Most routing paths still key off
  // deviceId, never the name — sendToDeviceName forms the one exception.
  // The TTS pipeline calls it so audio keeps reaching the right tab across
  // a page refresh, which always mints a fresh deviceId.
  const deviceNames = new Map<string, string>()
  // Speaker election state per connection (see sendSpeechToDeviceName): when
  // it connected, whether it is a dedicated voice client (voice node, Android
  // app) and when the user last touched it (ws.active).
  const speakers = new Map<string, { voiceClient: boolean; connectedAt: number; activeAt: number }>()
  // When each device name last saw user activity (ws.active), across all
  // its connections, kept after they close: the device the user is on.
  // Re-inserted on each report, so two reports within one millisecond
  // still rank by arrival.
  const nameActiveAt = new Map<string, number>()
  const markNameActive = (name: string, at: number): void => {
    const prev = nameActiveAt.get(name)
    if (prev !== undefined && at < prev) return
    nameActiveAt.delete(name)
    nameActiveAt.set(name, at)
  }
  let connectionCount = 0 // connection order; timestamps tie within a millisecond
  const tracker = createSubscriptionTracker()
  const binaryRegistry = createBinaryChannelRegistry()

  const registerChannel = (name: string, options: WsChannelOptions): void => {
    if (channels.has(name)) throw new Error(`Channel '${name}' already registered`)
    channels.set(name, options)
    for (const t of options.clientMessages) {
      clientTypeToChannel.set(t, name)
    }
    if (options.binary) {
      binaryRegistry.assignChannelId(name)
    }
  }

  const sendJson = (ws: WsLike, msg: WsMessage): void => {
    ws.send(JSON.stringify(msg))
  }

  const sendTo = (deviceId: string, msg: WsMessage): void => {
    const ws = connections.get(deviceId)
    if (ws) sendJson(ws, msg)
  }

  // Walk every announced name and forward to each match — covers multiple
  // tabs that share one physical device's name.
  const sendToDeviceName = (name: string, msg: WsMessage): void => {
    for (const [deviceId, storedName] of deviceNames) {
      if (storedName === name) sendTo(deviceId, msg)
    }
  }

  const sendSpeechToDeviceName = (name: string, msg: WsMessage, hints: SpeakerHints = {}): string | undefined => {
    const named = [...deviceNames].filter(([id, n]) => n === name && connections.has(id)).map(([id]) => id)
    if (named.length === 0) return undefined
    // Compared left to right: the first difference decides.
    const rank = (id: string): number[] => {
      const s = speakers.get(id)
      return [
        Number(id === hints.current),
        Number(s?.voiceClient ?? false),
        Number(id === hints.origin),
        s?.activeAt ?? 0,
        s?.connectedAt ?? 0
      ]
    }
    const speaker = named.reduce((best, id) => {
      const [a, b] = [rank(id), rank(best)]
      const at = a.findIndex((value, i) => value !== b[i])
      return a[at] > b[at] ? id : best
    })
    const { audio: _audio, ...silent } = msg as WsMessage & { audio?: unknown }
    for (const id of named) sendTo(id, id === speaker ? msg : (silent as WsMessage))
    return speaker
  }

  const getDeviceName = (deviceId: string): string | undefined => deviceNames.get(deviceId)

  const getLastActiveDeviceName = (): string | undefined => {
    // The newest time wins; on a tie, the later report (later in the map).
    let latest: string | undefined
    let latestAt = -Infinity
    for (const [name, at] of nameActiveAt) {
      if (at >= latestAt) [latest, latestAt] = [name, at]
    }
    return latest
  }

  const isDeviceNameConnected = (name: string): boolean => {
    for (const [deviceId, storedName] of deviceNames) {
      if (storedName === name && connections.has(deviceId)) return true
    }
    return false
  }

  const broadcast = (msg: WsMessage): void => {
    const data = JSON.stringify(msg)
    for (const ws of connections.values()) {
      ws.send(data)
    }
  }

  const broadcastToChannel = (channel: string, msg: WsMessage, scope?: Record<string, string>): void => {
    const subscribers = tracker.getSubscribers(channel, scope)
    const data = JSON.stringify(msg)
    for (const deviceId of subscribers) {
      const ws = connections.get(deviceId)
      if (ws) ws.send(data)
    }
  }

  const sendBinary = (channel: string, data: Buffer, scope?: Record<string, string>): void => {
    const channelId = binaryRegistry.getChannelId(channel)
    if (channelId === undefined) return
    const frame = encodeBinaryFrame(channelId, data)
    const subscribers = tracker.getSubscribers(channel, scope)
    for (const deviceId of subscribers) {
      const ws = connections.get(deviceId)
      if (ws) ws.send(frame)
    }
  }

  const sendBinaryTo = (deviceId: string, channel: string, data: Buffer): boolean => {
    const ws = connections.get(deviceId)
    if (!ws) return false
    const channelId = binaryRegistry.getChannelId(channel)
    if (channelId === undefined) return false
    ws.send(encodeBinaryFrame(channelId, data))
    return true
  }

  const sendError = (ws: WsLike, code: string, message: string): void => {
    ws.send(JSON.stringify({ type: 'error', code, message }))
  }

  const handleConnection = (ws: WsLike, deviceId: string, info?: ConnectionInfo): void => {
    connections.set(deviceId, ws)
    const ua = info?.userAgent
    speakers.set(deviceId, {
      voiceClient: !!ua && !ua.startsWith('Mozilla/'),
      connectedAt: ++connectionCount,
      activeAt: 0
    })
    // Default subscription to status channel
    tracker.subscribe(deviceId, ['status'])
    bus.emit({ type: 'ws.connected', timestamp: new Date().toISOString(), source: 'ws', payload: { deviceId } })

    ws.on('message', (raw: unknown) => {
      let msg: unknown
      if (typeof raw === 'string') {
        try {
          msg = JSON.parse(raw)
        } catch {
          sendError(ws, 'PARSE_ERROR', 'Invalid JSON')
          return
        }
      } else if (Buffer.isBuffer(raw)) {
        try {
          msg = JSON.parse(raw.toString())
        } catch {
          sendError(ws, 'PARSE_ERROR', 'Invalid JSON')
          return
        }
      } else {
        return
      }

      if (!isWsMessage(msg)) {
        sendError(ws, 'INVALID_MESSAGE', 'Message must have a type field')
        return
      }

      const { type } = msg

      // Built-in: ping
      if (type === 'ping') {
        sendJson(ws, { type: 'pong' })
        return
      }

      // Built-in: subscribe
      if (type === 'subscribe') {
        const sub = msg as { channels?: string[]; scope?: Record<string, string> }
        if (!Array.isArray(sub.channels)) {
          sendError(ws, 'INVALID_SUBSCRIBE', 'channels must be an array')
          return
        }
        // Check all channels are registered
        for (const ch of sub.channels) {
          if (!channels.has(ch)) {
            sendError(ws, 'UNKNOWN_CHANNEL', `Channel '${ch}' is not registered`)
            return
          }
        }
        tracker.subscribe(deviceId, sub.channels, sub.scope)
        // Invoke onSubscribe callbacks
        for (const ch of sub.channels) {
          channels.get(ch)?.onSubscribe?.(deviceId, sub.scope)
        }
        return
      }

      // Built-in: unsubscribe
      if (type === 'unsubscribe') {
        const unsub = msg as { channels?: string[] }
        if (Array.isArray(unsub.channels)) {
          // Invoke onUnsubscribe callbacks
          for (const ch of unsub.channels) {
            channels.get(ch)?.onUnsubscribe?.(deviceId)
          }
          tracker.unsubscribe(deviceId, unsub.channels)
        }
        return
      }

      // Built-in: ws.device-name — a friendly label the client sets for
      // this connection's device (phone, desktop, …). Most routing
      // decisions still key off deviceId; sendToDeviceName forms the one
      // exception — the TTS pipeline calls it so audio survives a
      // deviceId change across page refresh.
      if (type === 'ws.device-name') {
        const { deviceName, client } = msg as { deviceName?: string; client?: string }
        const s = speakers.get(deviceId)
        if (typeof deviceName === 'string' && deviceName.trim()) {
          deviceNames.set(deviceId, deviceName.trim())
          // A reconnecting tab may report activity before it names itself.
          if (s?.activeAt) markNameActive(deviceName.trim(), s.activeAt)
          for (const options of channels.values()) options.onDeviceName?.(deviceId)
        }
        // A voice client may name itself; the User-Agent covers older ones.
        if (s && client === 'voice-node') s.voiceClient = true
        return
      }

      // Built-in: ws.active — a browser tab gained focus or user input, or the
      // user spoke at a voice node. It ranks a tab above the other tabs of its
      // device name as speaker, and makes the name the last active one.
      if (type === 'ws.active') {
        const s = speakers.get(deviceId)
        if (s) s.activeAt = Date.now()
        const name = deviceNames.get(deviceId)
        if (s && name) markNameActive(name, s.activeAt)
        return
      }

      // Ack support
      if ((msg as WsMessage).ackId) {
        sendJson(ws, { type: 'ack', ackId: (msg as WsMessage).ackId })
      }

      // Route client message to channel handler
      const channelName = clientTypeToChannel.get(type)
      if (!channelName) {
        sendError(ws, 'UNKNOWN_TYPE', `Message type '${type}' is not registered to any channel`)
        return
      }
      const opts = channels.get(channelName)
      opts?.onMessage?.(type, msg, deviceId)
    })

    ws.on('close', () => {
      connections.delete(deviceId)
      deviceNames.delete(deviceId)
      speakers.delete(deviceId)
      const removedChannels = tracker.removeDevice(deviceId)
      // Invoke onDisconnect for all channels the device was subscribed to
      for (const ch of removedChannels) {
        channels.get(ch)?.onDisconnect?.(deviceId)
      }
      bus.emit({ type: 'ws.disconnected', timestamp: new Date().toISOString(), source: 'ws', payload: { deviceId } })
    })
  }

  const getConnectedDevices = (): string[] => [...connections.keys()]
  const getChannels = (): string[] => [...channels.keys()]

  return {
    registerChannel,
    handleConnection,
    broadcast,
    broadcastToChannel,
    sendTo,
    sendToDeviceName,
    sendSpeechToDeviceName,
    sendBinary,
    sendBinaryTo,
    getConnectedDevices,
    getChannels,
    getDeviceName,
    isDeviceNameConnected,
    getLastActiveDeviceName
  }
}
