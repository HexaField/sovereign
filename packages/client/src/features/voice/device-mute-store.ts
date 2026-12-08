// Device mute — one speech mute per device name, owned and kept by the
// server. It sends `voice.tts.mute { muted }` to every connection under the
// name: right after the connection announces its name, and on every change.
// This store only shows that state and asks the server to change it, so all
// tabs of the device and its voice node agree.

import { createSignal } from 'solid-js'
import type { WsStore } from '../../ws/ws-store.js'

const [deviceMuted, setDeviceMuted] = createSignal(false)

/** Reactive accessor: this device name is muted. */
export { deviceMuted }

let wsRef: WsStore | null = null

/** Follow the server's mute state. Call once at app init. Returns a cleanup function. */
export function initDeviceMuteStore(ws: WsStore): () => void {
  wsRef = ws
  const off = ws.on<{ type: string; muted: boolean }>('voice.tts.mute', (msg) => setDeviceMuted(msg.muted))
  return () => {
    off()
    wsRef = null
    setDeviceMuted(false)
  }
}

/** Ask the server to mute or unmute this device. The server's answer moves the
 *  state. Does nothing while disconnected: a queued request would arrive
 *  before the connection names itself, and the state shown may be old. */
export function toggleDeviceMute(): void {
  if (!wsRef?.connected()) return
  wsRef.send({ type: 'voice.tts.mute', muted: !deviceMuted() } as any)
}
