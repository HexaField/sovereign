// Voice streaming — WebSocket channel registration.
//
// Registers a `voice-stream` channel on the WS handler for real-time
// speech-to-text. The client sends audio chunks as base64 strings;
// the server accumulates and periodically transcribes via the batch
// whisper-stt HTTP endpoint, returning partial transcripts.
//
// Protocol:
//   Client → Server:
//     voice-stream.start  { format?: 'webm' | 'pcm16', sampleRate?: number, deliver?: 'presence' }
//     voice-stream.chunk  { audio: string }   (base64: webm, or raw 16-bit mono PCM)
//     voice-stream.stop   {}
//
//   Server → Client:
//     voice-stream.transcript  { text: string, final: boolean }   (to the streaming connection)
//     voice-stream.error       { message: string }
//     voice-stream.draft       { source, threadId, text, done }   (deliver: 'presence' only)
//     voice-stream.capture     { active: boolean }   (to the device name, on every start, stop and drop)
//
// deliver: 'presence' serves a client with no screen of its own (the voice
// node's push-to-talk). The live text goes as a draft to every connection
// sharing the streamer's device name, shown in the presence thread, and on
// stop the server sends the final text to the presence thread itself.
//
// voice-stream.capture tells every connection under a device name whether any
// of them captures speech now, so the device's speaker (the voice node) holds
// its speech instead of playing into the microphone.

import type { WsChannelOptions } from '@sovereign/core'
import { createStreamingManager } from './streaming.js'

/** Minimal WsHandler surface needed by the voice-stream channel. Avoids
 *  a hard dependency on @sovereign/primitives. */
interface WsHandlerLike {
  registerChannel(name: string, options: WsChannelOptions): void
  sendTo(deviceId: string, msg: Record<string, unknown>): void
  sendToDeviceName(name: string, msg: Record<string, unknown>): void
  getDeviceName(deviceId: string): string | undefined
}

export interface VoiceStreamChannelDeps {
  ws: WsHandlerLike
  /** The STT /transcribe endpoint, read when each stream starts so a config change applies. */
  transcribeUrl: () => string
  /** The presence thread, and how to send a voice message to it (deliver: 'presence'). */
  presence?: {
    threadId(): string | undefined
    send(text: string, opts: { deviceId: string; deviceName?: string }): Promise<{ delivered: boolean }>
  }
}

/** Where a presence-delivering stream's draft shows. */
interface Target {
  deviceName: string
  threadId: string
}

interface StartPayload {
  format?: string
  sampleRate?: number
  deliver?: string
}

export function registerVoiceStreamChannel(deps: VoiceStreamChannelDeps): void {
  const { ws, transcribeUrl, presence } = deps
  const manager = createStreamingManager()
  // The current presence-delivering stream per device.
  const delivering = new Map<string, Target>()
  // Per device, the last stop's send: messages land in the order spoken.
  const sends = new Map<string, Promise<void>>()
  // Connections capturing now, with their device name (kept: a dropped connection loses its name).
  const capturing = new Map<string, string>()

  const capture = (deviceId: string, on: boolean): void => {
    const name = capturing.get(deviceId) ?? ws.getDeviceName(deviceId)
    if (on && name) capturing.set(deviceId, name)
    else capturing.delete(deviceId)
    if (!name) return
    ws.sendToDeviceName(name, { type: 'voice-stream.capture', active: [...capturing.values()].includes(name) })
  }

  // Drafts come only from the device's current stream: a stopped stream's
  // late text or `done` would otherwise overwrite the next stream's draft.
  const draft = (source: string, target: Target | undefined, text: string, done: boolean): void => {
    if (!target || delivering.get(source) !== target) return
    ws.sendToDeviceName(target.deviceName, {
      type: 'voice-stream.draft',
      source,
      threadId: target.threadId,
      text,
      done
    })
  }

  ws.registerChannel('voice-stream', {
    serverMessages: [
      'voice-stream.transcript',
      'voice-stream.error',
      'voice-stream.draft',
      'voice-stream.capture',
      'voice.tts.stop'
    ],
    clientMessages: ['voice-stream.start', 'voice-stream.chunk', 'voice-stream.stop', 'voice.tts.stop'],
    onMessage(type, payload, deviceId) {
      // Stop speech now on the sender's device: every connection under its name
      // (the voice node and each tab) stops the clip it plays and drops its queue.
      if (type === 'voice.tts.stop') {
        const name = ws.getDeviceName(deviceId)
        if (name) ws.sendToDeviceName(name, { type: 'voice.tts.stop' })
        else ws.sendTo(deviceId, { type: 'voice.tts.stop' })
        return
      }

      if (type === 'voice-stream.start') {
        const start = (payload ?? {}) as StartPayload
        const deviceName = ws.getDeviceName(deviceId)
        const threadId = presence?.threadId()
        const target = start.deliver === 'presence' && deviceName && threadId ? { deviceName, threadId } : undefined
        if (target) delivering.set(deviceId, target)
        else {
          draft(deviceId, delivering.get(deviceId), '', true)
          delivering.delete(deviceId)
        }
        manager.startSession(deviceId, {
          transcribeUrl: transcribeUrl(),
          format: start.format === 'pcm16' ? 'pcm16' : 'webm',
          sampleRate: start.sampleRate,
          onTranscript(text, isFinal) {
            ws.sendTo(deviceId, {
              type: 'voice-stream.transcript',
              text,
              final: isFinal
            })
            if (!isFinal) draft(deviceId, target, text, false)
          },
          onError(err) {
            ws.sendTo(deviceId, {
              type: 'voice-stream.error',
              message: err.message
            })
          }
        })
        draft(deviceId, target, '', false)
        capture(deviceId, true)
        return
      }

      if (type === 'voice-stream.chunk') {
        const msg = payload as { audio?: string }
        const session = manager.getSession(deviceId)
        if (session && msg.audio) {
          session.pushChunk(msg.audio)
        }
        return
      }

      if (type === 'voice-stream.stop') {
        const target = delivering.get(deviceId)
        const final = manager.stopSession(deviceId)
        capture(deviceId, false)
        const sent = (sends.get(deviceId) ?? Promise.resolve())
          .then(() => final)
          .then(async (text) => {
            if (!target || !presence) return
            // Send first, then clear the draft: the message replaces it without a gap.
            if (text.trim()) {
              await presence
                .send(text, { deviceId, deviceName: target.deviceName })
                .catch((err: Error) => console.warn('[voice-stream] presence send failed:', err.message))
            }
            draft(deviceId, target, '', true)
            if (delivering.get(deviceId) === target) delivering.delete(deviceId)
          })
        sends.set(deviceId, sent)
        void sent.finally(() => {
          if (sends.get(deviceId) === sent) sends.delete(deviceId)
        })
        return
      }
    },

    onDisconnect(deviceId) {
      // Clean up if client disconnects mid-stream
      manager.abortSession(deviceId)
      if (capturing.has(deviceId)) capture(deviceId, false)
      draft(deviceId, delivering.get(deviceId), '', true)
      delivering.delete(deviceId)
    }
  })
}
