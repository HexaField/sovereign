// On-demand TTS — asks the server to speak a text on this device. Used by the
// "Play aloud" context menu item on assistant messages.
//
// With the device connected the server queues the reply (202) and its audio
// arrives over the WebSocket like any other reply. A device the server cannot
// reach gets the audio in the response (200), played here.

import { playBase64Audio } from './tts-player.js'
import { deviceName } from '../settings/device-name.js'
import { apiFetch } from '../../lib/api.js'

export type SpeakResult = { utterance: string } | { spokenText: string; durationMs: number }

/** Summarise and speak the given text via the server TTS pipeline.
 *  Throws on network/server errors, and while the device is muted. */
export async function speakText(text: string, threadId?: string): Promise<SpeakResult> {
  const deviceId = (window as unknown as { __sovereignDeviceId?: string }).__sovereignDeviceId
  const res = await apiFetch('/api/voice/speak', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, threadId, deviceId, deviceName: deviceName() || undefined })
  })

  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error((body as { error?: string }).error || `TTS failed (${res.status})`)
  }

  if (res.status === 202) return (await res.json()) as { utterance: string }

  const data = (await res.json()) as { audio: string; spokenText: string; durationMs: number }
  playBase64Audio(data.audio)

  return { spokenText: data.spokenText, durationMs: data.durationMs }
}
