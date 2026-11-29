// Voice — WebSocket channel registration.
//
// Registers a `voice-stream` channel on the WS handler for real-time
// speech-to-text and for the speech playback protocol. For speech-to-text the
// client sends audio chunks as base64 strings;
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
// its speech instead of playing into the microphone. The speech queue gets the
// same state, and times no playback report while a device captures.
//
// Speech playback (one queue of speech jobs per device name, speech-scheduler.ts):
//   Server → Client:
//     voice.tts.audio  { threadId, text, audio, kind: 'ack' | 'summary' | 'speak' | 'notify',
//                        utterance, chunk: { index, done }, durationMs }
//         threadId is empty for a notification with no thread.
//         audio: base64 WAV, on ONE connection under the device name (the others get the
//         message without it). index counts the utterance's clips from 0; done marks its last.
//     voice.tts.stop   {}                  (to every connection under the device name,
//                                          the sender too, ahead of the next job's audio)
//     voice.tts.mute   { muted: boolean }  the device's mute state: to every connection under
//                                          the name (the sender too) on each change, and to a
//                                          connection each time it announces its device name
//   Client → Server:
//     voice.tts.played { utterance, index, outcome: 'ended' | 'stopped' }
//         From the connection that played the clip: when its audio finished ('ended'), or
//         when stop or mute cut or dropped it ('stopped'). Nothing while the player holds;
//         a clip cut by a hold and replayed reports once, when it ends.
//     voice.tts.stop   {}                  skip the device's active job
//     voice.tts.mute   { muted: boolean }  set the device's mute: while muted it holds no job
//                                          and gets none. The server keeps it across restarts, so
//                                          a client never resends it on reconnect

import type { WsChannelOptions } from '@sovereign/core'
import { createStreamingManager } from './streaming.js'
import type { SpeechReport } from './speech-scheduler.js'

/** Minimal WsHandler surface needed by the voice-stream channel. Avoids
 *  a hard dependency on @sovereign/primitives. */
interface WsHandlerLike {
  registerChannel(name: string, options: WsChannelOptions): void
  sendTo(deviceId: string, msg: Record<string, unknown>): void
  sendToDeviceName(name: string, msg: Record<string, unknown>): void
  getDeviceName(deviceId: string): string | undefined
}

/** What a device's players tell the speech queue (createVoiceResponse). */
export interface SpeechControl {
  played(deviceName: string, report: SpeechReport): void
  stop(deviceName: string): void
  mute(deviceName: string, muted: boolean): void
  isMuted(deviceName: string): boolean
  capture(deviceName: string, active: boolean): void
}

export interface VoiceStreamChannelDeps {
  ws: WsHandlerLike
  /** The STT /transcribe endpoint, read when each stream starts so a config change applies. */
  transcribeUrl: () => string
  /** The speech queue the playback messages and capture state go to. */
  speech?: SpeechControl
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

function playbackReport(payload: unknown): SpeechReport | undefined {
  const { utterance, index, outcome } = (payload ?? {}) as Record<string, unknown>
  if (typeof utterance !== 'string' || !Number.isInteger(index) || (index as number) < 0) return
  if (outcome !== 'ended' && outcome !== 'stopped') return
  return { utterance, index: index as number, outcome }
}

export function registerVoiceStreamChannel(deps: VoiceStreamChannelDeps): void {
  const { ws, transcribeUrl, presence, speech } = deps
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
    const active = [...capturing.values()].includes(name)
    speech?.capture(name, active)
    ws.sendToDeviceName(name, { type: 'voice-stream.capture', active })
  }

  /** Send to every connection under the sender's device name (the voice node
   *  and each tab), or back to a sender with no name. Returns the name. */
  const toPlayers = (deviceId: string, msg: Record<string, unknown>): string | undefined => {
    const name = ws.getDeviceName(deviceId)
    if (name) ws.sendToDeviceName(name, msg)
    else ws.sendTo(deviceId, msg)
    return name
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
      'voice.tts.stop',
      'voice.tts.mute'
    ],
    clientMessages: [
      'voice-stream.start',
      'voice-stream.chunk',
      'voice-stream.stop',
      'voice.tts.played',
      'voice.tts.stop',
      'voice.tts.mute'
    ],
    onMessage(type, payload, deviceId) {
      // The players hear of a stop first: the queue's next clip must not
      // reach them ahead of it, or the stop would cut that clip.
      if (type === 'voice.tts.stop') {
        const name = toPlayers(deviceId, { type })
        if (name) speech?.stop(name)
        return
      }

      if (type === 'voice.tts.mute') {
        const { muted } = (payload ?? {}) as { muted?: unknown }
        if (typeof muted !== 'boolean') return
        const name = ws.getDeviceName(deviceId)
        if (!name || !speech) return
        speech.mute(name, muted)
        ws.sendToDeviceName(name, { type, muted })
        return
      }

      if (type === 'voice.tts.played') {
        const name = ws.getDeviceName(deviceId)
        const report = playbackReport(payload)
        if (name && report) speech?.played(name, report)
        return
      }

      if (type === 'voice-stream.start') {
        const url = transcribeUrl()
        if (!url) {
          ws.sendTo(deviceId, { type: 'voice-stream.error', message: 'No transcription service configured' })
          return
        }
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
          transcribeUrl: url,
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

    onDeviceName(deviceId) {
      const name = ws.getDeviceName(deviceId)
      if (name && speech) ws.sendTo(deviceId, { type: 'voice.tts.mute', muted: speech.isMuted(name) })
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
