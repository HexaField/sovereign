// TTS override store — "Speak every reply" in a thread's actions menu.
// Decouples TTS output from input modality.
//
// While a thread's override is on, every assistant turn on it triggers TTS
// routed to the device the user was last active on (the server's newest
// ws.active; the device that turned it on when none is known). The state's
// deviceName stays the device that turned it on. Turning it off restores the
// default behaviour (TTS only for voice-originated messages).
//
// State flows:
//   - Client → Server: `voice.tts-override` WS message (toggle)
//   - Server → Client: `voice.tts-override.state` WS message (broadcast)
//   - REST:             GET /api/voice/tts-override?threadId= (when a menu opens)
//
// The toggle carries the device name implicitly — the server resolves it
// from the WS connection that sent the message. All clients receive the
// state broadcast so every tab/device stays in sync — but only the device
// whose name matches the active override shows the item as checked.

import { createSignal } from 'solid-js'
import { apiFetch } from '../../lib/api.js'
import type { WsStore } from '../../ws/ws-store.js'
import { deviceName } from '../settings/device-name.js'
import { stopSpeechHere } from '../voice/tts-player.js'

/** Per thread, the device that holds the override (any device); null while off. */
const [holders, setHolders] = createSignal<Record<string, string | null>>({})

let wsRef: WsStore | null = null

function setHolder(threadId: string, device: string | null): void {
  setHolders((prev) => ({ ...prev, [threadId]: device }))
}

/** The device that holds the thread's override; null while it is off. */
export function ttsOverrideDevice(threadId: string): string | null {
  return holders()[threadId] ?? null
}

/** The thread's override is on AND routed to THIS device. */
export function ttsActiveHere(threadId: string): boolean {
  const target = ttsOverrideDevice(threadId)
  return !!target && target === deviceName()
}

/** Fetch a thread's current override state from the server. */
export async function loadTtsOverride(threadId: string): Promise<void> {
  try {
    const res = await apiFetch(`/api/voice/tts-override?threadId=${encodeURIComponent(threadId)}`)
    if (!res.ok) return
    const data = await res.json()
    setHolder(threadId, data.enabled ? data.deviceName : null)
  } catch {
    // Endpoint may not exist on older builds — degrade silently
  }
}

/**
 * Bind the store to the WS connection and listen for state broadcasts.
 * Call once at app init. Returns a cleanup function.
 */
export function initTtsOverrideStore(ws: WsStore): () => void {
  wsRef = ws

  // Live push — all clients receive state changes from any toggle
  const offState = ws.on<{ type: string; threadId: string; enabled: boolean; deviceName: string | null }>(
    'voice.tts-override.state',
    (msg) => setHolder(msg.threadId, msg.enabled ? msg.deviceName : null)
  )

  return () => {
    offState()
    wsRef = null
    setHolders({})
  }
}

/** Toggle a thread's TTS override.
 *  - Active here → turn OFF (no TTS for anyone) and stop speech on this device now
 *  - Not active here (off or on another device) → turn ON for this device */
export function toggleTtsOverride(threadId: string): void {
  if (!wsRef) return
  const activeHere = ttsActiveHere(threadId)
  wsRef.send({ type: 'voice.tts-override', threadId, enabled: !activeHere } as any)
  // Turning off also stops the speech playing now on this device, and its queue.
  if (activeHere) stopSpeechHere(wsRef)
  // Optimistic update — server confirms via state broadcast
  setHolder(threadId, activeHere ? null : deviceName() || null)
}
