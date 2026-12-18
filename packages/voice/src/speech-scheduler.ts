// Speech scheduler — one queue of speech jobs per device name, in front of
// the LLM.
//
// A job is one thing to be spoken (an acknowledgment, a turn summary, "Play
// aloud", or a notification). One job runs at a time per device, and its text
// is asked for only when it reaches the front. The active job streams that
// text (an LLM's reply, or a notification as written), cuts it
// into sentences, synthesises one sentence after another and sends every TTS
// chunk at once. How far synthesis runs ahead follows the seconds of audio the
// player holds, learned from its `voice.tts.played` reports. The job ends when
// its last clip is reported played, or when it is interrupted.
//
// Pure and dependency-injected: no I/O, and every timer goes through `clock`.

import { randomUUID } from 'node:crypto'
import type { SpeakerHints } from '@sovereign/primitives'

export type SpeechKind = 'ack' | 'summary' | 'speak' | 'notify'

/** Replies and notifications wait behind acknowledgments and "Play aloud". */
const waitsItsTurn = (kind: SpeechKind): boolean => kind === 'summary' || kind === 'notify'

/** Every timing and limit of the scheduler. */
export const SPEECH_TIMING = {
  /** Synthesise the next sentence while the audio buffered behind the clip
   *  now playing is shorter than this. */
  targetAheadMs: 4000,
  /** Complete sentences waiting for synthesis at which the LLM stream is held. */
  maxWaitingSentences: 2,
  /** A clip with no report counts as played this long after it should have
   *  played out. */
  reportGraceMs: 5000,
  /** The LLM stream is given up after this long without text. */
  textIdleMs: 15_000,
  /** A TTS request is given up after this long without a chunk. */
  ttsIdleMs: 120_000
} as const

/** The sentinel the summary LLM answers when a reply needs no speech. */
export const SKIP_SENTINEL = 'SKIP'

export interface SpeechJobRequest {
  kind: SpeechKind
  threadId: string
  /** What the job speaks about: the user's message (ack), the assistant's
   *  reply (summary), the text to read (speak) or the exact words (notify). */
  sourceText: string
  deviceName: string
  /** The connection the job was asked from, when known. */
  origin?: string
  /** Spoken instead when the LLM yields nothing to say: SKIP, no text, or a
   *  failure before the first sentence. */
  fallbackText?: string
  /** The chat queue message the job belongs to: the message an ack
   *  acknowledges, the message a summary answers. A summary makes only the ack
   *  of its own message stale; without it, any summary of the thread does. */
  queueId?: string
}

export interface SpeechJob extends Readonly<SpeechJobRequest> {
  /** The utterance id every clip of the job carries. */
  readonly id: string
}

/** One chunk of synthesised audio. `done` marks the last chunk of a sentence. */
export interface SpeechClip {
  /** Base64 WAV. */
  audio: string
  durationMs: number
  done: boolean
}

/** `voice.tts.audio` as it goes on the wire. */
export interface SpeechAudioMessage {
  type: 'voice.tts.audio'
  threadId: string
  text: string
  audio: string
  kind: SpeechKind
  utterance: string
  /** `index` counts the job's clips from 0; `done` marks its last one. */
  chunk: { index: number; done: boolean }
  durationMs: number
}

/** A player's `voice.tts.played`. */
export interface SpeechReport {
  utterance: string
  index: number
  outcome: 'ended' | 'stopped'
}

export type SpeechEnd =
  /** Every clip played (or its report timed out). */
  | 'played'
  /** Nothing to hear: SKIP, an empty reply, or every synthesis failed. */
  | 'silent'
  /** An acknowledgment overtaken by the reply it announced. */
  | 'stale'
  /** Removed from the queue with its thread. */
  | 'dropped'
  | 'stopped'
  | 'muted'
  /** No connection under the device name. */
  | 'unreachable'
  | 'shutdown'

export interface SpeechOutcome {
  end: SpeechEnd
  /** Clips a connection received. */
  delivered: number
  /** Epoch ms: the job was accepted by `enqueue`. */
  enqueuedAt: number
  /** Epoch ms: the job's whole text was known. Absent when it never ran. */
  textReadyAt?: number
  /** Epoch ms: the first clip reached a connection. */
  firstClipSentAt?: number
  settledAt: number
}

export interface SpeechClock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface SpeechSchedulerDeps {
  /** What a job says, as text deltas: the LLM's reply, or for `notify` the
   *  source text. */
  text(job: SpeechJob, signal: AbortSignal): AsyncIterable<string>
  /** Synthesise one sentence, handing over each chunk as it arrives. */
  synthesize(sentence: string, onChunk: (clip: SpeechClip) => void, signal: AbortSignal): Promise<void>
  /** Send a clip to one connection under the device name, which the transport
   *  elects: `current` spoke the job's last clip, `origin` asked for the job.
   *  Returns the connection that got it, or undefined when there is none. */
  send(deviceName: string, msg: SpeechAudioMessage, hints: SpeakerHints): string | undefined
  isConnected(deviceName: string): boolean
  /** The LLM finished a reply that has something to say. */
  onTextReady(job: SpeechJob, text: string): void
  /** Called exactly once for every job `enqueue` accepted. */
  onSettled(job: SpeechJob, outcome: SpeechOutcome): void
  onError(job: SpeechJob, stage: 'text' | 'tts', err: unknown): void
  clock?: SpeechClock
  newId?: () => string
}

export interface SpeechScheduler {
  /** Queue a job. Returns its utterance id, or undefined while the device is
   *  muted (and after shutdown). */
  enqueue(request: SpeechJobRequest): string | undefined
  played(deviceName: string, report: SpeechReport): void
  /** Skip the device's active job. */
  stop(deviceName: string): void
  /** While muted a device holds no job and accepts none. */
  mute(deviceName: string, muted: boolean): void
  isMuted(deviceName: string): boolean
  /** Remove a thread's waiting jobs on every device. Its notifications stay. */
  dropThread(threadId: string): void
  /** The device is capturing speech: its player holds, so no report is due. */
  capture(deviceName: string, active: boolean): void
  shutdown(): void
}

/** Playing length of a base64 WAV, or undefined when it is not a WAV. */
export function wavDurationMs(base64: string): number | undefined {
  const wav = Buffer.from(base64, 'base64')
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') return
  let byteRate = 0
  let at = 12
  while (at + 8 <= wav.length) {
    const id = wav.toString('latin1', at, at + 4)
    const size = wav.readUInt32LE(at + 4)
    if (id === 'fmt ' && at + 20 <= wav.length) byteRate = wav.readUInt32LE(at + 16)
    if (id === 'data') {
      // A streamed header can overstate the size: count the bytes present.
      return byteRate ? Math.round((Math.min(size, wav.length - at - 8) / byteRate) * 1000) : undefined
    }
    at += 8 + size + (size % 2)
  }
  return undefined
}

const SILENCE_MS = 10

/** A short silent WAV (24 kHz, 16-bit mono): closes an utterance whose last
 *  chunk had already gone out unmarked. */
const SILENCE = (() => {
  const rate = 24000
  const bytes = ((rate * SILENCE_MS) / 1000) * 2
  const wav = Buffer.alloc(44 + bytes)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + bytes, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(bytes, 40)
  return wav.toString('base64')
})()

const hasWord = (text: string): boolean => /[\p{L}\p{N}]/u.test(text)

const saysSkip = (opening: string): boolean => opening.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() === SKIP_SENTINEL

/** Cut the complete sentences off `text`. While the text still grows, a
 *  sentence ends at `.`, `!` or `?` followed by whitespace: one at the very end
 *  may be the point of "3.5" whose second half has not arrived. */
function cutSentences(text: string): { sentences: string[]; rest: string } {
  const sentences: string[] = []
  let from = 0
  for (const match of text.matchAll(/[.!?](?=\s)/g)) {
    sentences.push(text.slice(from, match.index + 1).trim())
    from = match.index + 1
  }
  return { sentences, rest: text.slice(from).trimStart() }
}

/** Whether a whole LLM reply says that nothing needs speaking. */
export function skipsSpeech(reply: string): boolean {
  const firstLine = reply.trim().split('\n')[0]
  return saysSkip(splitSentences(firstLine)[0] ?? '')
}

/** All sentences of a finished text. */
function splitSentences(text: string): string[] {
  const { sentences, rest } = cutSentences(text)
  return [...sentences, rest.trim()].filter(hasWord)
}

interface Waiting {
  job: SpeechJob
  /** Enqueue order across all devices. */
  order: number
  enqueuedAt: number
  textReadyAt?: number
  firstClipSentAt?: number
}

interface Clip {
  text: string
  audio: string
  durationMs: number
}

/** Wakes whoever waits on a condition of the active job. */
function createGate() {
  let waiters: Array<() => void> = []
  return {
    notify(): void {
      const woken = waiters
      waiters = []
      for (const wake of woken) wake()
    },
    async until(ready: () => boolean): Promise<void> {
      while (!ready()) await new Promise<void>((resolve) => waiters.push(resolve))
    }
  }
}

interface Run extends Waiting {
  abort: AbortController
  gate: ReturnType<typeof createGate>
  /** Complete sentences waiting for synthesis. */
  sentences: string[]
  /** Sentences accepted so far. */
  accepted: number
  /** LLM text that is not yet a complete sentence. */
  partial: string
  textDone: boolean
  /** A sentence's last chunk, kept until it is known whether more follows. */
  held?: Clip
  /** Clips sent and not yet reported, oldest (the one playing) first. */
  unplayed: Array<{ index: number; durationMs: number }>
  delivered: number
  /** A clip marked `done` went out. */
  closed: boolean
  /** The pipeline sends nothing more. */
  finished: boolean
  speaker?: string
  reportTimer?: unknown
}

interface Device {
  name: string
  queue: Waiting[]
  active?: Run
  muted: boolean
  capturing: boolean
}

export function createSpeechScheduler(deps: SpeechSchedulerDeps): SpeechScheduler {
  const clock: SpeechClock = deps.clock ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
  }
  const newId = deps.newId ?? randomUUID
  const devices = new Map<string, Device>()
  /** The newest summary's enqueue order, per message it answers (its queue id),
   *  or per thread for a summary that names none. */
  const lastSummary = new Map<string, number>()
  const MAX_SUMMARY_KEYS = 1000
  const summaryKey = (job: SpeechJob): string => job.queueId ?? `thread:${job.threadId}`
  let order = 0
  let shut = false

  function deviceFor(name: string): Device {
    let device = devices.get(name)
    if (!device) {
      device = { name, queue: [], muted: false, capturing: false }
      devices.set(name, device)
    }
    return device
  }

  function settled(waiting: Waiting, end: SpeechEnd, delivered = 0): void {
    const { job, enqueuedAt, textReadyAt, firstClipSentAt } = waiting
    try {
      deps.onSettled(job, { end, delivered, enqueuedAt, textReadyAt, firstClipSentAt, settledAt: Date.now() })
    } catch (err) {
      console.error('[speech] onSettled failed:', err)
    }
  }

  // ── Queue ──────────────────────────────────────────────────────────

  /** Start the next job, after the current call stack unwinds. */
  function pump(device: Device): void {
    queueMicrotask(() => {
      while (!shut && !device.active && !device.muted) {
        const next = device.queue.shift()
        if (!next) return
        const { job } = next
        if (job.kind === 'ack' && (lastSummary.get(summaryKey(job)) ?? 0) > next.order) settled(next, 'stale')
        else if (!deps.isConnected(device.name)) settled(next, 'unreachable')
        else start(device, next)
      }
    })
  }

  function start(device: Device, next: Waiting): void {
    const run: Run = {
      ...next,
      abort: new AbortController(),
      gate: createGate(),
      sentences: [],
      accepted: 0,
      partial: '',
      textDone: false,
      unplayed: [],
      delivered: 0,
      closed: false,
      finished: false
    }
    device.active = run
    const fail = (stage: 'text' | 'tts') => (err: unknown) => {
      if (device.active !== run) return
      deps.onError(run.job, stage, err)
      finish(device, run, 'silent')
    }
    write(device, run).catch(fail('text'))
    voice(device, run).catch(fail('tts'))
  }

  /** End the active job and move on. */
  function finish(device: Device, run: Run, end: SpeechEnd): void {
    if (device.active !== run) return
    device.active = undefined
    clock.clearTimeout(run.reportTimer)
    run.abort.abort()
    run.gate.notify()
    settled(run, end, run.delivered)
    pump(device)
  }

  // ── Pipeline ───────────────────────────────────────────────────────

  /** Await `work`, but give up when `signal` aborts, or after `idleMs`
   *  without a call to `touch`. */
  function watched<T>(work: (touch: () => void) => Promise<T>, idleMs: number, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      let timer: unknown
      let over = false
      const end = (settle: () => void): void => {
        if (over) return
        over = true
        clock.clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        settle()
      }
      const onAbort = (): void => end(() => reject(signal.reason))
      const touch = (): void => {
        if (over) return
        clock.clearTimeout(timer)
        timer = clock.setTimeout(() => end(() => reject(new Error(`no output for ${idleMs} ms`))), idleMs)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      touch()
      work(touch).then(
        (value) => end(() => resolve(value)),
        (err) => end(() => reject(err))
      )
    })
  }

  /** An abort signal of its own that also follows the job's. */
  function childOf(run: Run): AbortController {
    const child = new AbortController()
    if (run.abort.signal.aborted) child.abort()
    else run.abort.signal.addEventListener('abort', () => child.abort(), { once: true })
    return child
  }

  /** LLM side: stream text and cut it into sentences. */
  async function write(device: Device, run: Run): Promise<void> {
    const { job, abort, gate } = run
    const llm = childOf(run)
    let whole = ''
    let skipped = false
    // Only an LLM answers with the sentinel: a notification may say "skip".
    const skips = (opening: string): boolean => job.kind !== 'notify' && saysSkip(opening)

    const accept = (sentence: string): void => {
      if (skipped || !hasWord(sentence)) return
      if (run.accepted === 0 && skips(sentence)) {
        skipped = true
        return
      }
      run.accepted++
      run.sentences.push(sentence)
    }

    try {
      const iterator = deps.text(job, llm.signal)[Symbol.asyncIterator]()
      while (!skipped) {
        await gate.until(() => abort.signal.aborted || run.sentences.length < SPEECH_TIMING.maxWaitingSentences)
        if (abort.signal.aborted) return
        const next = await watched(() => iterator.next(), SPEECH_TIMING.textIdleMs, llm.signal)
        if (next.done) break
        whole += next.value
        run.partial += next.value
        // A first line that says SKIP needs no terminator.
        const opening = run.partial.trimStart()
        if (run.accepted === 0 && opening.includes('\n') && skips(opening.slice(0, opening.indexOf('\n')))) {
          skipped = true
          break
        }
        const { sentences, rest } = cutSentences(run.partial)
        run.partial = rest
        sentences.forEach(accept)
        flushHeld(device, run)
        gate.notify()
      }
      if (!skipped) accept(run.partial.trim())
      if (skipped) {
        llm.abort()
        void iterator.return?.()?.catch(() => {})
      }
    } catch (err) {
      if (abort.signal.aborted) return
      llm.abort()
      deps.onError(job, 'text', err)
      whole = ''
    }
    if (abort.signal.aborted) return

    run.partial = ''
    if (run.accepted === 0) {
      const fallback = splitSentences(job.fallbackText ?? '')
      run.accepted = fallback.length
      run.sentences.push(...fallback)
    } else if (whole) {
      deps.onTextReady(job, whole.trim())
    }
    run.textReadyAt = Date.now()
    run.textDone = true
    flushHeld(device, run)
    gate.notify()
  }

  /** Seconds of audio buffered behind the clip now playing. */
  const aheadMs = (run: Run): number => run.unplayed.slice(1).reduce((sum, clip) => sum + clip.durationMs, 0)

  /** TTS side: one sentence after another, as far ahead as the target. */
  async function voice(device: Device, run: Run): Promise<void> {
    const { abort, gate } = run
    for (;;) {
      await gate.until(
        () =>
          abort.signal.aborted ||
          (run.sentences.length === 0 ? run.textDone : aheadMs(run) < SPEECH_TIMING.targetAheadMs)
      )
      if (abort.signal.aborted) return
      const sentence = run.sentences.shift()
      if (sentence === undefined) break
      gate.notify()
      await synthesizeSentence(device, run, sentence)
    }
    if (run.delivered > 0 && !run.closed) {
      emit(device, run, { text: '', audio: SILENCE, durationMs: SILENCE_MS }, true)
    }
    run.finished = true
    endIfPlayed(device, run)
  }

  async function synthesizeSentence(device: Device, run: Run, sentence: string): Promise<void> {
    const tts = childOf(run)
    let complete = false
    const intake = (clip: SpeechClip): void => {
      if (tts.signal.aborted || complete) return
      complete = clip.done
      const measured = wavDurationMs(clip.audio)
      // A chunk without samples carries nothing to play.
      if (!clip.audio || measured === 0) return
      const out = { text: sentence, audio: clip.audio, durationMs: measured ?? clip.durationMs }
      if (clip.done) {
        run.held = out
        flushHeld(device, run)
      } else {
        emit(device, run, out, false)
      }
    }
    try {
      await watched(
        (touch) =>
          deps.synthesize(
            sentence,
            (clip) => {
              touch()
              intake(clip)
            },
            tts.signal
          ),
        SPEECH_TIMING.ttsIdleMs,
        tts.signal
      )
    } catch (err) {
      if (run.abort.signal.aborted) return
      tts.abort()
      deps.onError(run.job, 'tts', err)
    }
  }

  /** Send the held chunk once it is known whether it is the job's last. */
  function flushHeld(device: Device, run: Run): void {
    const clip = run.held
    if (!clip) return
    const more = run.sentences.length > 0 || hasWord(run.partial)
    if (!more && !run.textDone) return
    run.held = undefined
    emit(device, run, clip, !more)
  }

  function emit(device: Device, run: Run, clip: Clip, done: boolean): void {
    if (device.active !== run) return
    const index = run.delivered
    const speaker = deps.send(
      device.name,
      {
        type: 'voice.tts.audio',
        threadId: run.job.threadId,
        text: clip.text,
        audio: clip.audio,
        kind: run.job.kind,
        utterance: run.job.id,
        chunk: { index, done },
        durationMs: clip.durationMs
      },
      { current: run.speaker, origin: run.job.origin }
    )
    if (!speaker) return finish(device, run, 'unreachable')
    run.speaker = speaker
    run.firstClipSentAt ??= Date.now()
    run.delivered++
    if (done) run.closed = true
    run.unplayed.push({ index, durationMs: clip.durationMs })
    if (run.unplayed.length === 1) armReport(device, run)
  }

  // ── Playback reports ───────────────────────────────────────────────

  /** Time the report of the clip now playing. `graceSpent`: the clip before
   *  was counted for want of a report, so this one, already sent, has been
   *  playing for the grace by now. Waiting the grace again for every clip
   *  would leave a silent player's queue further behind with each one. */
  function armReport(device: Device, run: Run, graceSpent = false): void {
    clock.clearTimeout(run.reportTimer)
    const head = run.unplayed[0]
    if (!head || device.capturing) return
    run.reportTimer = clock.setTimeout(
      () => {
        if (!deps.isConnected(device.name)) finish(device, run, 'unreachable')
        else consume(device, run, head.index, true)
      },
      head.durationMs + (graceSpent ? 0 : SPEECH_TIMING.reportGraceMs)
    )
  }

  /** Every clip up to `index` has played: reported, or `overdue`. */
  function consume(device: Device, run: Run, index: number, overdue = false): void {
    if (!run.unplayed.length || index < run.unplayed[0].index) return
    run.unplayed = run.unplayed.filter((clip) => clip.index > index)
    armReport(device, run, overdue)
    run.gate.notify()
    endIfPlayed(device, run)
  }

  function endIfPlayed(device: Device, run: Run): void {
    if (run.finished && run.unplayed.length === 0) finish(device, run, run.delivered ? 'played' : 'silent')
  }

  return {
    enqueue(request) {
      if (shut) return undefined
      const waiting: Waiting = { job: { ...request, id: newId() }, order: ++order, enqueuedAt: Date.now() }
      const { job } = waiting
      if (job.kind === 'summary') {
        lastSummary.set(summaryKey(job), waiting.order)
        if (lastSummary.size > MAX_SUMMARY_KEYS) lastSummary.delete(lastSummary.keys().next().value!)
        // An ack that has not spoken yet has nothing left to announce: the one
        // of the message this summary answers, not one of a later message.
        for (const other of devices.values()) {
          const run = other.active
          if (
            run &&
            run.job.kind === 'ack' &&
            run.job.threadId === job.threadId &&
            summaryKey(run.job) === summaryKey(job) &&
            run.delivered === 0
          ) {
            finish(other, run, 'stale')
          }
        }
      }
      const device = deviceFor(job.deviceName)
      if (device.muted) return undefined
      // Acks and "Play aloud" go ahead of what waits its turn.
      const behind = waitsItsTurn(job.kind) ? -1 : device.queue.findIndex((w) => waitsItsTurn(w.job.kind))
      if (behind < 0) device.queue.push(waiting)
      else device.queue.splice(behind, 0, waiting)
      pump(device)
      return job.id
    },

    played(deviceName, report) {
      const device = devices.get(deviceName)
      const run = device?.active
      if (!device || !run || run.job.id !== report.utterance) return
      if (!Number.isInteger(report.index) || report.index < 0 || report.index >= run.delivered) return
      // Every player sends `voice.tts.stop` before its `stopped` reports, so a
      // `stopped` report that still finds its job means a cut the server was
      // not told about.
      if (report.outcome === 'stopped') finish(device, run, 'stopped')
      else consume(device, run, report.index)
    },

    stop(deviceName) {
      const device = devices.get(deviceName)
      if (device?.active) finish(device, device.active, 'stopped')
    },

    mute(deviceName, muted) {
      const device = deviceFor(deviceName)
      device.muted = muted
      if (!muted) return pump(device)
      const waiting = device.queue.splice(0)
      if (device.active) finish(device, device.active, 'muted')
      for (const item of waiting) settled(item, 'muted')
    },

    isMuted: (deviceName) => devices.get(deviceName)?.muted ?? false,

    dropThread(threadId) {
      const ofThread = ({ job }: Waiting): boolean => job.threadId === threadId && job.kind !== 'notify'
      for (const device of devices.values()) {
        const dropped = device.queue.filter(ofThread)
        device.queue = device.queue.filter((w) => !ofThread(w))
        for (const item of dropped) settled(item, 'dropped')
      }
    },

    capture(deviceName, active) {
      const device = deviceFor(deviceName)
      if (device.capturing === active) return
      device.capturing = active
      if (device.active) armReport(device, device.active)
    },

    shutdown() {
      shut = true
      for (const device of devices.values()) {
        const waiting = device.queue.splice(0)
        if (device.active) finish(device, device.active, 'shutdown')
        for (const item of waiting) settled(item, 'shutdown')
      }
    }
  }
}
