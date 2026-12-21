// Voice Response Module — spoken replies.
//
// Four kinds of speech job, queued per device name (speech-scheduler.ts):
//   1. ack — on a voice message: a brief contextual acknowledgment, spoken
//      on the originating device.
//   2. summary — when the assistant response arrives: a spoken summary of it.
//   3. speak — "Play aloud" from a client.
//   4. notify — a notification an agent sent (`notification.sent`): its title
//      and body as written, on the device the user was last active on.
//
// Speech answers the user. A reply is spoken when it answers a voice message,
// or, under a thread's TTS override, when the user caused the run (`userCaused`
// on `chat.turn.completed`, decided in @sovereign/chat). A background run
// reaches the user only through a notification.
//
// The scheduler asks for a job's text when it reaches the front, synthesises it
// sentence by sentence and sends each audio chunk at once. Every job needs a
// TTS URL; an acknowledgment and a voice message's reply also need
// `config.voice.autoTts`.  Dependency-injected — no cross-package imports.

import path from 'node:path'
import type { EventBus } from '@sovereign/core'
import { createWriteThroughFile, type SpeakerHints, type WriteThroughFile } from '@sovereign/primitives'
import {
  createSpeechScheduler,
  skipsSpeech,
  type SpeechClip,
  type SpeechClock,
  type SpeechJob,
  type SpeechOutcome
} from './speech-scheduler.js'

// ── Types ──────────────────────────────────────────────────────────────

export interface VoiceResponseConfig {
  autoTts: boolean
  ttsUrl: string
  ackDelayMs: number
  /** System prompt for acknowledgment generation. When empty, uses a
   *  built-in generic default. */
  ackSystemPrompt: string
  /** System prompt for spoken summary generation. When empty, uses a
   *  built-in generic default. */
  summarySystemPrompt: string
}

export type LlmMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string }

export interface LlmCompleter {
  complete(
    messages: LlmMessage[],
    opts?: { signal?: AbortSignal }
  ): Promise<{
    choices: Array<{ message: { content: string | null } }>
  }>
  /** Optional streaming variant. When present, the scheduler reads the reply
   *  as it is written (a SKIP shows in its first line); the speech starts once
   *  the text is whole. */
  stream?(
    messages: LlmMessage[],
    opts?: { signal?: AbortSignal }
  ): AsyncGenerator<{
    choices: Array<{ delta: { content?: string | null } }>
  }>
}

/** A single audio chunk from TTS streaming. */
export interface TtsStreamChunk {
  index: number
  total: number
  sentence: string
  audio: Buffer
  durationMs: number
  done: boolean
}

export interface VoiceResponseDeps {
  bus: EventBus
  synthesize: (text: string) => Promise<{ audio: Buffer; durationMs: number }>
  /** Stream the TTS of a job's whole text as audio chunks, from ONE engine
   *  request, so the tone holds from sentence to sentence. When provided, each
   *  chunk goes to the player as it arrives. Falls back to single synthesize()
   *  when absent. */
  synthesizeStream?: (
    text: string,
    onChunk: (chunk: TtsStreamChunk) => void,
    options?: { signal?: AbortSignal }
  ) => Promise<void>
  /** Lightweight LLM for ack/summary generation (local-llm inference client). */
  llm: LlmCompleter
  /** Fetch the last N turns for a thread. */
  getRecentTurns: (threadId: string, limit: number) => Promise<Array<{ role: string; content: string }>>
  /** Push a JSON message to the connections announced under a device name.
   *  The name persists across reconnects, so it reaches the right tab after
   *  a page refresh mints a fresh deviceId. A message carrying `audio` plays
   *  on ONE of those connections, which the transport elects using `hints`.
   *  Returns the deviceId that got the audio. */
  sendToDeviceName: (deviceName: string, msg: Record<string, unknown>, hints?: SpeakerHints) => string | void
  /** Resolve a live connection's announced device name from its deviceId. */
  getDeviceName: (deviceId: string) => string | undefined
  /** The device name the user was last active on (the newest `ws.active`
   *  under any name), or undefined when no activity is known. TTS-override
   *  summaries and notifications go there, so they follow the user between
   *  devices. */
  getLastActiveDeviceName: () => string | undefined
  /** Whether any live connection announces this device name. */
  isDeviceConnected: (deviceName: string) => boolean
  /** Deliver a summary as a push notification: its device had no connection,
   *  so none of it was heard. */
  pushFallback: (threadId: string, text: string) => void
  /** Current config (called per-event so hot-reload works). */
  config: () => VoiceResponseConfig
  /** Data directory for persisting state across restarts. */
  dataDir: string
  /** Timers of the speech queue. */
  clock?: SpeechClock
}

// ── Prompt defaults ───────────────────────────────────────────────────
// Generic, personality-free fallbacks. Production deployments override
// these via config.json → voice.prompts.ackSystem / summarySystem.

const DEFAULT_ACK_SYSTEM = `You generate brief spoken acknowledgments for a voice assistant.
Given the user's message and recent conversation context, produce a single short sentence
confirming you received the request and will work on it. Include a tiny amount of context
from the request so the user knows you understood.

Rules:
- One sentence only, under 20 words.
- Never use markdown, code, or special formatting.
- Speak naturally as a calm, competent assistant.

Examples:
- "Looking into the build logs now."
- "Running that analysis for you now."
- "Checking on the deployment status."
- "On it — pulling up the test results now."`

export const DEFAULT_SUMMARY_SYSTEM = `You summarize assistant responses into brief spoken language for a voice assistant.
Convert the assistant's written response into a concise spoken summary suitable for text-to-speech.

Rules:
- If the response is already brief and conversational (a short acknowledgment, greeting, or simple confirmation that adds no value when read aloud after the initial voice acknowledgment), respond with exactly "SKIP" and nothing else.
- Keep it under 3 sentences for short responses, under 5 for longer ones.
- Strip ALL markdown, code blocks, URLs, file paths, and technical formatting.
- Rephrase code-heavy content as plain descriptions of what happened.
- Speak naturally — this gets read aloud.
- If the response contains a list of items, mention the count and highlight the most important ones.
- For error reports, state what failed and what to do next.`

/** The first `max` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair (an emoji).
 *  A lone half makes the JSON request to the LLM invalid. */
export function cutText(text: string, max: number): string {
  const cut = text.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}

/** The LLM prompt that turns a written reply into a spoken one.
 *  `systemPrompt` is the configured override; empty uses the default. */
export function spokenSummaryMessages(text: string, systemPrompt?: string): LlmMessage[] {
  return [
    { role: 'system', content: systemPrompt || DEFAULT_SUMMARY_SYSTEM },
    { role: 'user', content: `Summarize this assistant response for spoken delivery:\n\n${cutText(text, 4000)}` }
  ]
}

/** "Play aloud" reads this much of the source text when the LLM yields no summary. */
export const SPEAK_FALLBACK_CHARS = 500

/** A spoken notification reads at most this much. */
export const NOTIFY_MAX_CHARS = 400

/** The words of a spoken notification: its title, then its body, as written.
 *  A title without end punctuation gets a full stop, so the two do not run
 *  together; a long one is cut after a whole word. */
export function notificationSpeech(title: string, body: string): string {
  const head = title.trim()
  const text = [!head || /[.!?]$/.test(head) ? head : `${head}.`, body.trim()].filter(Boolean).join('\n')
  if (text.length <= NOTIFY_MAX_CHARS) return text
  const cut = text.slice(0, NOTIFY_MAX_CHARS + 1).search(/\s\S*$/)
  return cutText(text, cut > 0 ? cut : NOTIFY_MAX_CHARS).trimEnd()
}

// ── Module ─────────────────────────────────────────────────────────────

/** Tracks which threads have a pending voice interaction so the summary
 *  pipeline knows to fire when the assistant turn arrives. Keys TTS
 *  routing off deviceName rather than deviceId, so a page refresh mid-turn
 *  — which mints a fresh deviceId — still finds the originating tab. */
interface VoiceOrigin {
  deviceName: string
  /** The connection the voice request came from, when known: the reply's origin. */
  deviceId?: string
  threadId: string
  /** The chat queue message, when its events name it. A record without one is
   *  keyed by its thread and counts as dispatched. */
  queueId?: string
  /** False while the message waits in the chat queue behind a running turn:
   *  the turn that finishes then is not the one that answers it. */
  dispatched?: boolean
  timestamp: number
}

export function createVoiceResponse(deps: VoiceResponseDeps) {
  const {
    bus,
    synthesize,
    synthesizeStream,
    llm,
    getRecentTurns,
    sendToDeviceName,
    getDeviceName,
    getLastActiveDeviceName,
    isDeviceConnected,
    pushFallback,
    config,
    dataDir
  } = deps

  type TtsOverrideRecord = Record<string, { deviceName: string }>
  type PendingVoiceRecord = Record<string, VoiceOrigin>

  const overrideFile: WriteThroughFile<TtsOverrideRecord> = createWriteThroughFile<TtsOverrideRecord>({
    filePath: path.join(dataDir, 'voice', 'tts-override.json'),
    version: 1,
    defaultValue: {},
    debounceMs: 0,
    label: 'tts-override'
  })

  const pendingFile: WriteThroughFile<PendingVoiceRecord> = createWriteThroughFile<PendingVoiceRecord>({
    filePath: path.join(dataDir, 'voice', 'pending-voice.json'),
    version: 1,
    defaultValue: {},
    debounceMs: 0,
    label: 'pending-voice'
  })

  function emitVoiceError(stage: string, message: string, threadId?: string): void {
    bus.emit({
      type: 'voice.error',
      timestamp: new Date().toISOString(),
      source: 'voice-response',
      payload: { stage, message, threadId }
    })
  }

  const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

  /** The muted device names: the server owns each device's mute. */
  const mutesFile = createWriteThroughFile<string[]>({
    filePath: path.join(dataDir, 'voice', 'device-mutes.json'),
    version: 1,
    defaultValue: [],
    debounceMs: 0,
    label: 'device-mutes'
  })

  // ── LLM side of a job ─────────────────────────────────────────────

  async function ackMessages(threadId: string, userText: string): Promise<LlmMessage[]> {
    // Recent context (last 4 turns)
    let context: Array<{ role: string; content: string }> = []
    try {
      context = await getRecentTurns(threadId, 4)
    } catch {
      // No history yet — proceed without context
    }
    // Config override takes precedence, then the fallback
    const system = config().ackSystemPrompt || DEFAULT_ACK_SYSTEM
    const ask = `New user message: "${userText}"\n\nGenerate a brief spoken acknowledgment.`
    const history = context.map((t) => `${t.role}: ${cutText(t.content ?? '', 200)}`).join('\n')
    return [
      { role: 'system', content: system },
      { role: 'user', content: history ? `Recent conversation:\n${history}\n\n${ask}` : ask }
    ]
  }

  /** What a job says, asked for when the job reaches the front. */
  async function* jobText(job: SpeechJob, signal: AbortSignal): AsyncGenerator<string> {
    if (job.kind === 'notify') {
      yield job.sourceText
      return
    }
    const messages =
      job.kind === 'ack'
        ? await ackMessages(job.threadId, job.sourceText)
        : spokenSummaryMessages(job.sourceText, config().summarySystemPrompt)
    if (signal.aborted) return
    if (!llm.stream) {
      const completion = await llm.complete(messages, { signal })
      yield completion.choices?.[0]?.message?.content ?? ''
      return
    }
    for await (const chunk of llm.stream(messages, { signal })) {
      const delta = chunk.choices?.[0]?.delta?.content
      if (delta) yield delta
    }
  }

  // ── TTS side of a job ─────────────────────────────────────────────

  async function synthesizeText(
    sentence: string,
    onChunk: (clip: SpeechClip) => void,
    signal: AbortSignal
  ): Promise<void> {
    if (!synthesizeStream) {
      const { audio, durationMs } = await synthesize(sentence)
      onChunk({ audio: audio.toString('base64'), durationMs, done: true })
      return
    }
    await synthesizeStream(
      sentence,
      ({ audio, durationMs, done }) => onChunk({ audio: audio.toString('base64'), durationMs, done }),
      { signal }
    )
  }

  // ── Reply text → simple conversation view and push ────────────────
  //
  // Every summary job is announced with `presence.reply.pending` and answered
  // with exactly one of `presence.reply` (the spoken text) or
  // `presence.reply.dropped`, so the view holds its raw copy of the turn until
  // the spoken one is known not to come.

  /** Spoken text of the summary jobs still queued or playing, by utterance id. */
  const readyText = new Map<string, string>()
  /** Aborts the LLM calls made for devices that had no connection. */
  const offline = new AbortController()

  function emitReply(threadId: string, text: string, replyId: string): void {
    bus.emit({
      type: 'presence.reply',
      timestamp: new Date().toISOString(),
      source: 'voice-response',
      payload: { modality: 'voice', text, threadId, replyId }
    })
  }

  function emitReplyDropped(threadId: string, replyId: string): void {
    bus.emit({
      type: 'presence.reply.dropped',
      timestamp: new Date().toISOString(),
      source: 'voice-response',
      payload: { threadId, replyId }
    })
  }

  /** Offline replies whose LLM call is still running, by utterance id. */
  const offlineReplies = new Map<string, string>()

  /** The device had no connection before the LLM ran: write the summary for
   *  the push notification and the simple view. */
  async function summarizeForPush(job: SpeechJob): Promise<void> {
    const { id, threadId } = job
    offlineReplies.set(id, threadId)
    try {
      const messages = spokenSummaryMessages(job.sourceText, config().summarySystemPrompt)
      const completion = await llm.complete(messages, { signal: offline.signal })
      const text = completion.choices?.[0]?.message?.content?.trim()
      if (!offlineReplies.delete(id)) return
      if (!text || skipsSpeech(text)) return emitReplyDropped(threadId, id)
      emitReply(threadId, text, id)
      pushFallback(threadId, text)
    } catch (err) {
      if (!offlineReplies.delete(id)) return
      console.error(`[voice-response] summary generation failed for ${threadId}: ${errorText(err)}`)
      emitVoiceError('summary-generation', errorText(err), threadId)
      emitReplyDropped(threadId, id)
    }
  }

  // ── The queue ─────────────────────────────────────────────────────

  function onSettled(job: SpeechJob, outcome: SpeechOutcome): void {
    const { end, delivered } = outcome
    console.log(`[voice-response] ${job.kind} for ${job.deviceName} ${end} after ${delivered} clip(s)`)
    // The record a gate can learn from: how each job ended and when.
    bus.emit({
      type: 'voice.speech.settled',
      timestamp: new Date(outcome.settledAt).toISOString(),
      source: 'voice-response',
      payload: {
        jobId: job.id,
        kind: job.kind,
        threadId: job.threadId,
        ...(job.queueId ? { queueId: job.queueId } : {}),
        end,
        delivered,
        enqueuedAt: outcome.enqueuedAt,
        ...(outcome.textReadyAt !== undefined ? { textReadyAt: outcome.textReadyAt } : {}),
        ...(outcome.firstClipSentAt !== undefined ? { firstClipSentAt: outcome.firstClipSentAt } : {}),
        settledAt: outcome.settledAt
      }
    })
    if (job.kind !== 'summary') return
    const text = readyText.get(job.id)
    readyText.delete(job.id)
    if (end === 'unreachable' && delivered === 0) {
      if (text === undefined) void summarizeForPush(job)
      else pushFallback(job.threadId, text)
    } else if (text === undefined) {
      emitReplyDropped(job.threadId, job.id)
    }
  }

  const scheduler = createSpeechScheduler({
    text: jobText,
    synthesize: synthesizeText,
    send: (deviceName, msg, hints) => {
      const speaker = sendToDeviceName(deviceName, { ...msg }, hints)
      return typeof speaker === 'string' ? speaker : undefined
    },
    isConnected: isDeviceConnected,
    onTextReady(job, text) {
      if (job.kind !== 'ack' && job.kind !== 'summary') return
      sendToDeviceName(job.deviceName, { type: `voice.${job.kind}.pending`, threadId: job.threadId, text })
      if (job.kind !== 'summary') return
      readyText.set(job.id, text)
      emitReply(job.threadId, text, job.id)
    },
    onSettled,
    onError(job, stage, err) {
      const label = stage === 'tts' ? 'tts-synthesis' : `${job.kind}-generation`
      console.error(`[voice-response] ${label} failed for ${job.threadId || job.deviceName}: ${errorText(err)}`)
      // A voice error starts a self-heal run, which may send a notification to
      // say so: that one would fail and report again, with no end.
      if (job.kind === 'notify') return
      emitVoiceError(label, errorText(err), job.threadId || undefined)
    },
    clock: deps.clock
  })
  for (const deviceName of mutesFile.read()) scheduler.mute(deviceName, true)

  function queueSummary(
    threadId: string,
    responseText: string,
    turnAt: string,
    deviceName: string,
    origin?: string,
    queueId?: string
  ): void {
    // Skip very short responses
    if (!config().ttsUrl || responseText.trim().length < 5) return
    const replyId = scheduler.enqueue({
      kind: 'summary',
      threadId,
      sourceText: responseText,
      deviceName,
      origin,
      queueId
    })
    if (!replyId) return
    // The job starts in a later microtask, so this precedes its reply.
    bus.emit({
      type: 'presence.reply.pending',
      timestamp: new Date().toISOString(),
      source: 'voice-response',
      payload: { threadId, replyId, turnAt }
    })
  }

  // ── Event subscriptions ───────────────────────────────────────────

  // Listen for TTS override toggle from the client
  bus.on('voice.tts-override', (event) => {
    const payload = event.payload as {
      threadId?: string
      enabled?: boolean
      deviceName?: string
    }
    if (!payload?.threadId) return

    if (payload.enabled && payload.deviceName) {
      overrideFile.updateSync((prev) => ({ ...prev, [payload.threadId!]: { deviceName: payload.deviceName! } }))
      console.log(`[voice-response] TTS override ON for ${payload.threadId} → ${payload.deviceName}`)
    } else {
      overrideFile.updateSync((prev) => {
        const next = { ...prev }
        delete next[payload.threadId!]
        return next
      })
      console.log(`[voice-response] TTS override OFF for ${payload.threadId}`)
      scheduler.dropThread(payload.threadId)
    }

    const current = overrideFile.read()
    bus.emit({
      type: 'voice.tts-override.state',
      timestamp: new Date().toISOString(),
      source: 'voice-response',
      payload: {
        threadId: payload.threadId,
        enabled: payload.threadId in current,
        deviceName: current[payload.threadId]?.deviceName ?? null
      }
    })
  })

  // A voice message gets its acknowledgment once, when it arrives
  // (`chat.message.origin`): a message queued behind a running turn is
  // acknowledged then, not when the turn ahead has finished. `chat.message.sent`
  // (the dispatch) marks its record dispatched, and acknowledges only a message
  // whose arrival was never seen (a restart in between, or an event without a
  // queue id).
  interface VoiceMessage {
    threadId?: string
    text?: string
    queueId?: string
    origin?: { modality?: string; deviceId?: string; deviceName?: string }
  }

  /** Record a voice message as pending and acknowledge it. */
  function admit(payload: VoiceMessage, dispatched: boolean): void {
    if (!payload?.threadId || !payload?.text) return
    if (payload.origin?.modality !== 'voice') return

    const deviceName =
      (payload.origin?.deviceId && getDeviceName(payload.origin.deviceId)) || payload.origin?.deviceName
    if (!deviceName) {
      console.warn('[voice-response] voice message carries no device name — TTS audio has nowhere to route')
      return
    }

    const cfg = config()
    if (!cfg.autoTts || !cfg.ttsUrl) return

    const { threadId, text, queueId } = payload

    const deviceId = payload.origin?.deviceId
    pendingFile.updateSync((prev) => ({
      ...prev,
      [queueId ?? threadId]: {
        deviceName,
        ...(deviceId ? { deviceId } : {}),
        threadId,
        ...(queueId ? { queueId, dispatched } : {}),
        timestamp: Date.now()
      }
    }))

    scheduler.enqueue({ kind: 'ack', threadId, sourceText: text, deviceName, origin: deviceId, queueId })
  }

  bus.on('chat.message.origin', (event) => {
    const payload = event.payload as VoiceMessage
    if (!payload?.queueId) return
    admit(payload, false)
  })

  bus.on('chat.message.sent', (event) => {
    const payload = event.payload as VoiceMessage
    const known = payload?.queueId ? pendingFile.read()[payload.queueId] : undefined
    if (!known) return admit(payload, true)
    pendingFile.updateSync((prev) => ({
      ...prev,
      [payload.queueId!]: { ...known, dispatched: true, timestamp: Date.now() }
    }))
  })

  // Listen for assistant turns completing
  bus.on('chat.turn.completed', (event) => {
    const payload = event.payload as {
      threadId?: string
      turn?: { role?: string; content?: string }
      userCaused?: boolean
    }
    if (!payload?.threadId) return
    if (payload.turn?.role !== 'assistant') return

    const responseText = payload.turn?.content ?? ''
    if (!responseText) return

    // The turn that answers a voice message is the one its dispatch opened: the
    // oldest dispatched record of the thread. A message still queued behind this
    // turn waits for its own.
    const [originKey, origin] =
      Object.entries(pendingFile.read())
        .filter(([, record]) => record.threadId === payload.threadId && record.dispatched !== false)
        .sort(([, a], [, b]) => a.timestamp - b.timestamp)[0] ?? []
    const override = overrideFile.read()[payload.threadId]
    console.log(
      `[voice-response] chat.turn.completed: thread=${payload.threadId} pending=${!!origin} override=${!!override} userCaused=${!!payload.userCaused} contentLen=${responseText.length}`
    )

    if (origin && originKey) {
      pendingFile.updateSync((prev) => {
        const next = { ...prev }
        delete next[originKey]
        return next
      })
      queueSummary(payload.threadId, responseText, event.timestamp, origin.deviceName, origin.deviceId, origin.queueId)
      return
    }

    if (override && payload.userCaused) {
      // The user's current device, not the one that switched TTS on; the
      // stored name only when no activity is known (e.g. after a restart).
      const target = getLastActiveDeviceName() || override.deviceName
      queueSummary(payload.threadId, responseText, event.timestamp, target)
    }
  })

  // Only a notification an agent sent: the automatic rules and bridges, which
  // announce `notification.created` alone, are too noisy to speak.
  bus.on('notification.sent', (event) => {
    const { title, body, entityType, entityId } = event.payload as {
      title: string
      body: string
      entityType?: string
      entityId?: string
    }
    const deviceName = getLastActiveDeviceName()
    if (!config().ttsUrl || !deviceName || !isDeviceConnected(deviceName)) return
    // A muted device accepts no job.
    scheduler.enqueue({
      kind: 'notify',
      threadId: entityType === 'thread' ? (entityId ?? '') : '',
      sourceText: notificationSpeech(title, body),
      deviceName
    })
  })

  // Expire stale voice origins (safety valve — 5 minutes)
  const EXPIRE_MS = 5 * 60 * 1000
  /** A message waiting in the chat queue may wait out a long turn; one that is
   *  never dispatched (cancelled) leaves its record this long. */
  const EXPIRE_QUEUED_MS = 60 * 60 * 1000

  function expireStale(): void {
    const now = Date.now()
    const current = pendingFile.read()
    let changed = false
    const next = { ...current }
    for (const [key, origin] of Object.entries(next)) {
      if (now - origin.timestamp > (origin.dispatched === false ? EXPIRE_QUEUED_MS : EXPIRE_MS)) {
        delete next[key]
        changed = true
      }
    }
    if (changed) pendingFile.writeSync(next)
  }

  // Expire on boot and periodically
  expireStale()
  const expiryTimer = setInterval(expireStale, 60_000)

  return {
    getTtsOverride(threadId: string): { enabled: boolean; deviceName: string | null } {
      const entry = overrideFile.read()[threadId]
      return { enabled: !!entry, deviceName: entry?.deviceName ?? null }
    },
    /** "Play aloud": queue a spoken version of `text` on a device. Returns the
     *  utterance id, or undefined while the device is muted. */
    speak(request: { deviceName: string; text: string; threadId?: string; origin?: string }): string | undefined {
      const { deviceName, text, threadId = '', origin } = request
      return scheduler.enqueue({
        kind: 'speak',
        threadId,
        sourceText: text,
        deviceName,
        origin,
        fallbackText: cutText(text, SPEAK_FALLBACK_CHARS)
      })
    },
    /** A player's `voice.tts.played`. */
    played: scheduler.played,
    /** `voice.tts.stop`: skip the device's active job. */
    stop: scheduler.stop,
    /** `voice.tts.mute`: a muted device holds no job and accepts none. Kept
     *  across restarts. */
    mute(deviceName: string, muted: boolean): void {
      mutesFile.updateSync((prev) => {
        const others = prev.filter((name) => name !== deviceName)
        return muted ? [...others, deviceName] : others
      })
      scheduler.mute(deviceName, muted)
    },
    isMuted: scheduler.isMuted,
    /** The device started or ended capturing speech. */
    capture: scheduler.capture,
    shutdown() {
      clearInterval(expiryTimer)
      scheduler.shutdown()
      offline.abort()
      for (const [replyId, threadId] of offlineReplies) {
        offlineReplies.delete(replyId)
        emitReplyDropped(threadId, replyId)
      }
      overrideFile.flush()
      pendingFile.flush()
    }
  }
}
