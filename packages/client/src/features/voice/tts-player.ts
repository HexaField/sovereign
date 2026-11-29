// TTS audio player — receives voice.tts.audio JSON messages from the
// server and plays them through the Web Audio API.
//
// The server sends WAV audio as base64-encoded JSON on the chat WS
// channel, one reply at a time from its speech queue. Every clip goes
// through one local queue (tts-queue.ts): a reply's clips play back to back
// with no gap, a cue sounds between back-to-back replies, and only an
// explicit stop cuts playback short. "Play aloud" audio uses the same queue.
//
// For each clip the server sends, this tab answers `voice.tts.played` once:
// 'ended' when the clip has played out, 'stopped' when a stop or a mute cut
// or dropped it. The server paces synthesis and its queue by these reports.
// `voice.tts.stop` (another tab or player skipped the reply) and
// `voice.tts.mute { muted: true }` (the device was muted, from here or any
// other connection under its name) stop playback here; the server holds the
// mute state and sends no audio while muted.
//
// The server routes TTS by device NAME (a page refresh mints a fresh
// deviceId), and sends the audio to ONE connection under that name: the
// others get the message without `audio`. It prefers the tab the user
// touched last, so each tab reports focus and input as `ws.active`.

import { createSignal } from 'solid-js'
import type { WsStore } from '../../ws/ws-store.js'
import { startMediaKeepAlive, updateNowPlaying, isKeepAliveActive } from './media-session.js'
import { createSpeechQueue } from './tts-queue.js'

let audioContext: AudioContext | null = null
/** Sources started and still to end. */
const sources = new Set<AudioBufferSourceNode>()
const [playing, setPlaying] = createSignal(false)
let cleanup: (() => void) | null = null

function getAudioContext(): AudioContext {
  if (!audioContext) {
    audioContext = new AudioContext()
  }
  // Resume if suspended (browser autoplay policy)
  if (audioContext.state === 'suspended') {
    void audioContext.resume()
  }
  return audioContext
}

/** Stop all TTS playback now and drop everything queued. */
export function interruptTts(): void {
  speech.stop()
}

/** Skip the reply being spoken on this device: this tab at once, and through
 *  the server every connection under this device name (the voice node and
 *  other tabs). The server then moves on to the device's next reply. */
export function stopSpeechHere(ws: WsStore): void {
  // The stop goes out ahead of the 'stopped' reports the interrupt sends.
  ws.send({ type: 'voice.tts.stop' } as any)
  interruptTts()
}

/** Convert a base64 string to an ArrayBuffer. */
function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

/** The Web Audio side of the speech queue. */
const speech = createSpeechQueue<AudioBuffer>(
  {
    decode: async (clip) => getAudioContext().decodeAudioData(clip.slice(0)),
    start(buffer, at) {
      const ctx = getAudioContext()
      const source = ctx.createBufferSource()
      source.buffer = buffer
      source.connect(ctx.destination)
      // The audio clock places a clip to the sample: scheduled at the end of
      // the one before, it follows without a gap.
      const startAt = Math.max(at ?? 0, ctx.currentTime)
      const done = new Promise<void>((resolve) => {
        source.onended = () => {
          sources.delete(source)
          resolve()
        }
      })
      source.start(startAt)
      sources.add(source)
      return { endsAt: startAt + buffer.duration, done }
    },
    async cue() {
      // Two soft rising tones: one reply ended, the next begins.
      const ctx = getAudioContext()
      const t = ctx.currentTime
      for (const [freq, at] of [
        [660, 0],
        [880, 0.11]
      ] as const) {
        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.frequency.value = freq
        gain.gain.setValueAtTime(0.0001, t + at)
        gain.gain.exponentialRampToValueAtTime(0.08, t + at + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.1)
        osc.connect(gain).connect(ctx.destination)
        osc.start(t + at)
        osc.stop(t + at + 0.1)
      }
      // The tones, then a short breath before the next reply.
      await new Promise((r) => setTimeout(r, 400))
    },
    stop() {
      for (const source of sources) {
        try {
          source.stop()
        } catch {
          // already stopped
        }
      }
      sources.clear()
    }
  },
  { onActiveChange: setPlaying }
)

export interface TtsAudioMessage {
  threadId?: string
  kind?: string
  text?: string
  audio?: string
  /** The clip's place in its reply; `done` marks the last one. */
  chunk?: { index: number; done: boolean }
  /** The reply this clip belongs to; its chunks share the id. */
  utterance?: string
}

let fallbackUtterance = 0

/** The reply a message belongs to: the server's id, or for an older server
 *  thread + kind, renewed at chunk 0 and for every unchunked clip. */
const openFallback = new Map<string, string>()
function utteranceOf(msg: TtsAudioMessage): string {
  if (msg.utterance) return msg.utterance
  const key = `${msg.threadId ?? ''}:${msg.kind ?? ''}`
  if (!msg.chunk || msg.chunk.index === 0 || !openFallback.has(key))
    openFallback.set(key, `local-${++fallbackUtterance}`)
  return openFallback.get(key)!
}

/** Handle one voice.tts.audio message that carries audio: queue it. */
function handleIncomingAudio(ws: WsStore, msg: TtsAudioMessage): void {
  // Start the media keep-alive on first TTS playback — the voice
  // interaction serves as the user gesture that satisfies autoplay policy.
  if (!isKeepAliveActive()) startMediaKeepAlive()

  // Show the spoken text on the lock screen / notification shade
  if (msg.text) updateNowPlaying(msg.text)

  const { utterance, chunk } = msg
  speech.enqueue({
    utterance: utteranceOf(msg),
    clip: base64ToArrayBuffer(msg.audio as string),
    last: !chunk || chunk.done,
    priority: msg.kind === 'ack',
    // An older server sends no ids to report against.
    report:
      utterance && chunk
        ? (outcome) => ws.send({ type: 'voice.tts.played', utterance, index: chunk.index, outcome } as any)
        : undefined
  })
}

const ACTIVE_THROTTLE_MS = 5_000

/** Report this tab as active (focused or touched) so the server picks it
 *  to speak. Throttled; sent again on every reconnect while focused. Only
 *  after the user has interacted with the page: before that the browser's
 *  autoplay policy keeps its audio suspended, so it must not win. Never
 *  while disconnected: a queued report would arrive late and stale. */
function reportActivity(ws: WsStore): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
  let last = 0
  const report = (force = false): void => {
    if (document.visibilityState !== 'visible' || !document.hasFocus() || !ws.connected()) return
    if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return
    if (!force && Date.now() - last < ACTIVE_THROTTLE_MS) return
    last = Date.now()
    ws.send({ type: 'ws.active' } as any)
  }
  const onFocus = (): void => report(true)
  const onInput = (): void => report()
  const onVisible = (): void => report(true)
  window.addEventListener('focus', onFocus)
  window.addEventListener('pointerdown', onInput, { passive: true })
  window.addEventListener('keydown', onInput)
  document.addEventListener('visibilitychange', onVisible)
  const unsubReconnect = ws.on('ws.reconnected', () => report(true))
  report(true)
  return () => {
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('pointerdown', onInput)
    window.removeEventListener('keydown', onInput)
    document.removeEventListener('visibilitychange', onVisible)
    unsubReconnect()
  }
}

/** Wire up the TTS player to listen for voice.tts.audio messages.
 *  Call once at app startup. Returns a cleanup function. */
export function initTtsPlayer(ws: WsStore): () => void {
  if (cleanup) cleanup() // idempotent re-init

  // Listen for TTS audio messages (base64-encoded WAV in JSON)
  const unsubAudio = ws.on('voice.tts.audio', (msg: any) => {
    if (!msg.audio) return
    console.log(`[tts-player] ${msg.kind ?? 'audio'}: "${msg.text?.slice(0, 60) ?? ''}"`)
    handleIncomingAudio(ws, msg)
  })
  // Speech stopped on this device name (a button here, in another tab or on another player).
  const unsubStop = ws.on('voice.tts.stop', () => interruptTts())
  // The device was muted: drop what plays and waits here.
  const unsubMute = ws.on('voice.tts.mute', (msg: any) => {
    if (msg.muted) interruptTts()
  })
  const stopReporting = reportActivity(ws)

  // Log status messages for debugging
  const unsubAckPending = ws.on('voice.ack.pending', (msg: any) => {
    console.log('[tts-player] ack pending:', msg.text)
  })

  const unsubSummaryPending = ws.on('voice.summary.pending', (msg: any) => {
    console.log('[tts-player] summary pending:', msg.text)
  })

  cleanup = () => {
    unsubAudio()
    unsubStop()
    unsubMute()
    unsubAckPending()
    unsubSummaryPending()
    stopReporting()
    interruptTts()
  }

  return cleanup
}

/** Queue base64-encoded WAV audio as one reply, ahead of replies still
 *  waiting. Used by the on-demand "Play aloud" context menu. */
export function playBase64Audio(base64: string): void {
  if (!isKeepAliveActive()) startMediaKeepAlive()
  speech.enqueue({
    utterance: `play-aloud-${++fallbackUtterance}`,
    clip: base64ToArrayBuffer(base64),
    last: true,
    priority: true
  })
}

/** Whether TTS audio plays or waits to play (reactive). */
export function isTtsPlaying(): boolean {
  return playing()
}
