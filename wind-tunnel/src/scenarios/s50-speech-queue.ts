// S50: the server's speech queue, heard by a device that plays in real time.
// The mock voice LLM and TTS run at the measured speeds (`/mock/voice-timing`).
// A scripted player takes each clip as it arrives, "plays" it for its length
// straight after the one before, and answers `voice.tts.played`.
//   1. Latency and flow: a multi-sentence summary starts soon after the turn
//      ends, its chunks arrive in order, and each one is there before the
//      audio ahead of it runs out. Repeated for three first-audio samples.
//   2. Interrupt: a stop skips to the next reply, whose audio the forwarded
//      stop does not cut; the acknowledgment that reply overtook is dropped.
//   3. Mute: drops the playing and the waiting replies, holds no backlog, and
//      reaches every connection of the device, the sender too.
//   4. A silent device (no reports) does not block the queue.

import WebSocket from 'ws'
import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'

const NAME = 'WT-Speech'
const NODE_UA = 'Python/3.14 websockets/15.0'
const BROWSER_UA = 'Mozilla/5.0 (X11) WindTunnel'
/** First summary audio after the turn ends. A job is one TTS request for its
 *  whole text (one tone from sentence to sentence), so speech starts after the
 *  LLM has written the text: this six-sentence summary takes about 3.2 s to
 *  decode at the measured speed, then the first chunk of audio about 0.7 s.
 *  An acknowledgment (one sentence) and a notification start within about 1 s. */
const FIRST_AUDIO_LIMIT_MS = 5_000
/** After a silent device's audio has played out, its next reply may take this
 *  long: the server's 5 s grace, once, plus that reply's own first audio. */
const SILENT_LIMIT_MS = 9_000
/** The agent turn of a timed sample takes this long, so the acknowledgment has played out. */
const SLOW_TURN_MS = 6_000

const LONG_REPLY = [
  'Report s50-long.',
  ...Array.from(
    { length: 12 },
    (_, i) =>
      `Step ${i + 1} moved one part of the speech pipeline into place, ran its checks, and recorded what it found for review.`
  )
].join(' ')

const LONG_SUMMARY =
  'The build finished and every test passed. ' +
  'The queue now lives in its own module, so each device speaks one reply at a time. ' +
  'Acknowledgments go ahead of waiting summaries, but they never cut off a reply that is already playing. ' +
  'A stop skips the current reply and starts the next one straight away. ' +
  'Muting drops everything that waits, and unmuting plays no backlog. ' +
  'Nothing else needs your attention right now.'

const SHORT_REPLY = 'Report s50-short. A short note for the speech check.'
const SHORT_SUMMARY = 'A short note arrived. That is all.'

interface Clip {
  utterance: string
  threadId: string
  kind: string
  index: number
  done: boolean
  durationMs: number
  /** The length the WAV itself holds. */
  wavMs: number
  /** The message carried every field of the contract. */
  complete: boolean
  arrivedAt: number
  startAt: number
  endsAt: number
  outcome?: 'ended' | 'stopped'
  timer?: ReturnType<typeof setTimeout>
}

const now = () => performance.now()
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until<T>(probe: () => T | undefined | false, timeoutMs: number): Promise<T | undefined> {
  const deadline = now() + timeoutMs
  while (now() < deadline) {
    const found = probe()
    if (found) return found
    await settle(20)
  }
  return undefined
}

/** A connection announced under the device name, with every message it got. */
async function connect(baseUrl: string, userAgent: string, onMessage: (msg: any) => void): Promise<WebSocket> {
  const ws = new WebSocket(baseUrl.replace(/^http/, 'ws') + '/ws', { headers: { 'User-Agent': userAgent } })
  ws.on('message', (raw) => onMessage(JSON.parse(raw.toString())))
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'subscribe', channels: ['chat'] }))
      ws.send(JSON.stringify({ type: 'ws.device-name', deviceName: NAME }))
      resolve()
    })
    ws.on('error', reject)
  })
  return ws
}

/** A player: clips sound back to back in the order they arrive, each for its
 *  own length, and each is reported once when it ends or is cut. */
function createPlayer() {
  const clips: Clip[] = []
  const turns: { threadId: string; content: string; at: number }[] = []
  /** `voice.tts.stop` and `voice.tts.mute` as the server sent them here. */
  const echoes: { type: string; muted?: boolean; at: number }[] = []
  const cut = new Set<string>()
  let ws: WebSocket
  let tail = 0
  let reporting = true

  const send = (msg: object) => ws.send(JSON.stringify(msg))
  const finish = (clip: Clip, outcome: 'ended' | 'stopped') => {
    if (clip.outcome) return
    clearTimeout(clip.timer)
    clip.outcome = outcome
    if (reporting) send({ type: 'voice.tts.played', utterance: clip.utterance, index: clip.index, outcome })
  }
  const stopPlayback = () => {
    for (const clip of clips) {
      if (clip.outcome) continue
      cut.add(clip.utterance)
      finish(clip, 'stopped')
    }
    tail = 0
  }

  function receive(msg: any): void {
    const at = now()
    if (msg.type === 'chat.turn' && msg.turn?.role === 'assistant') {
      turns.push({ threadId: msg.threadId, content: String(msg.turn.content ?? ''), at })
    } else if (msg.type === 'voice.tts.stop' || msg.type === 'voice.tts.mute') {
      echoes.push({ type: msg.type, muted: msg.muted, at })
      if (msg.type === 'voice.tts.stop' || msg.muted) stopPlayback()
    } else if (msg.type === 'voice.tts.audio' && msg.audio) {
      // 24 kHz mono 16-bit WAV: 48 bytes of audio a millisecond.
      const wavMs = (Buffer.from(msg.audio, 'base64').length - 44) / 48
      const durationMs = msg.durationMs ?? wavMs
      const startAt = Math.max(at, tail)
      const clip: Clip = {
        utterance: msg.utterance,
        threadId: msg.threadId,
        kind: msg.kind,
        index: msg.chunk?.index ?? 0,
        done: msg.chunk?.done ?? true,
        durationMs,
        wavMs,
        complete: !!msg.utterance && !!msg.chunk && typeof msg.durationMs === 'number',
        arrivedAt: at,
        startAt,
        endsAt: startAt + durationMs
      }
      clips.push(clip)
      if (cut.has(clip.utterance)) return finish(clip, 'stopped')
      tail = clip.endsAt
      clip.timer = setTimeout(() => finish(clip, 'ended'), clip.endsAt - at)
    }
  }

  return {
    clips,
    turns,
    echoes,
    receive,
    attach(socket: WebSocket) {
      ws = socket
    },
    /** Skip the reply, as a player's stop control does. */
    stop() {
      send({ type: 'voice.tts.stop' })
      stopPlayback()
    },
    mute(muted: boolean) {
      send({ type: 'voice.tts.mute', muted })
      if (muted) stopPlayback()
    },
    /** A silent device plays but sends no reports. */
    report(on: boolean) {
      reporting = on
    },
    /** Stop playing without telling the server (the scenario's end). */
    dispose() {
      for (const clip of clips) clearTimeout(clip.timer)
    }
  }
}

export const s50SpeechQueue: Scenario = {
  id: 's50',
  name: 'Speech Queue',
  description:
    'timed voice LLM and TTS, a real-time player: first-audio latency, no gaps, interrupt, mute, stale ack, silent device',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl } = ctx
    const problems: string[] = []
    const metrics: Record<string, unknown> = {}
    const check = (ok: unknown, problem: string) => {
      if (!ok) problems.push(problem)
      return !!ok
    }

    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${mockLlmUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
      if (!res.ok) throw new Error(`POST ${path} → ${res.status}`)
    }
    await post('/mock/voice-timing', {})
    // First match wins: the voice LLM's prompts quote the messages below them.
    for (const [pattern, response, delayMs] of [
      ['Generate a brief spoken acknowledgment', 'On it.'],
      ['Summarize this assistant response[\\s\\S]*s50-long', LONG_SUMMARY],
      ['Summarize this assistant response[\\s\\S]*s50-short', SHORT_SUMMARY],
      ['s50 slow long', LONG_REPLY, SLOW_TURN_MS],
      ['s50 quick long', LONG_REPLY],
      ['s50 quick short', SHORT_REPLY]
    ] as const) {
      await post('/mock/script', { pattern, response, delayMs })
    }

    const player = createPlayer()
    const ws = await connect(client.baseUrl, NODE_UA, player.receive)
    player.attach(ws)
    const observed: { type: string; muted?: boolean }[] = []
    let observer: WebSocket | undefined
    const threads: string[] = []
    await settle(300)

    /** Send a voice message on a new thread. */
    const say = async (text: string) => {
      const thread = await client.createThread({ label: `swt-s50-${threads.length}` })
      threads.push(thread.id)
      await client.sendMessage(thread.id, `Please run the ${text} check`, {
        origin: { modality: 'voice', deviceName: NAME }
      })
      return thread.id as string
    }
    const turnOf = (threadId: string, timeoutMs = 30_000) =>
      until(() => player.turns.find((t) => t.threadId === threadId), timeoutMs)
    const summaryOf = (threadId: string, timeoutMs = 20_000) =>
      until(() => player.clips.find((c) => c.threadId === threadId && c.kind === 'summary'), timeoutMs)
    const replyDone = (threadId: string, timeoutMs: number) =>
      until(() => {
        const mine = player.clips.filter((c) => c.threadId === threadId && c.kind === 'summary')
        return mine.some((c) => c.done) && player.clips.every((c) => c.outcome)
      }, timeoutMs)
    const round = (ms: number) => Math.round(ms)

    try {
      // ── 1. First audio and flow ────────────────────────────────────
      const latencies: number[] = []
      for (let sample = 0; sample < 3; sample++) {
        const id = await say('s50 slow long')
        const turn = await turnOf(id)
        const first = turn && (await summaryOf(id))
        if (!check(turn && first, `sample ${sample + 1}: no summary audio`)) break
        latencies.push(round(first!.arrivedAt - turn!.at))
        if (sample > 0) {
          player.stop()
          await settle(1_000)
          continue
        }
        // The first sample plays out whole.
        check(await replyDone(id, 60_000), 'the long summary never finished')
        const reply = player.clips.filter((c) => c.threadId === id && c.kind === 'summary')
        const margins = reply.slice(1).map((c, i) => reply[i].endsAt - c.arrivedAt)
        const starved = margins.filter((m) => m < 0)
        const sorted = [...margins].sort((a, b) => a - b)
        metrics.longReply = {
          clips: reply.length,
          audioMs: round(reply.reduce((n, c) => n + c.durationMs, 0)),
          gaps: starved.length,
          silenceMs: round(-starved.reduce((n, m) => n + m, 0)),
          minMarginMs: sorted.length ? round(sorted[0]) : null,
          medianMarginMs: sorted.length ? round(sorted[Math.floor(sorted.length / 2)]) : null,
          ackPlayedOutBeforeTurn: player.clips
            .filter((c) => c.threadId === id && c.kind === 'ack')
            .every((c) => c.endsAt <= turn!.at)
        }
        check(reply.length > 5, `the long summary came in only ${reply.length} clips`)
        check(
          reply.every((c, i) => c.index === i),
          `chunks out of order: ${reply.map((c) => c.index)}`
        )
        check(
          reply.every((c, i) => c.done === (i === reply.length - 1)),
          'done is not on exactly the last chunk'
        )
        check(starved.length === 0, `${starved.length} gaps in the long summary`)
      }
      metrics.firstAudioMs = latencies
      check(
        latencies.length === 3 && latencies.every((ms) => ms <= FIRST_AUDIO_LIMIT_MS),
        `first summary audio took ${latencies.join('/')} ms after the turn (limit ${FIRST_AUDIO_LIMIT_MS})`
      )

      // ── 2. Interrupt, and the acknowledgment it overtook ───────────
      const playing = await say('s50 quick long')
      check(await summaryOf(playing), 'interrupt: the first reply never played')
      const waiting = await say('s50 quick long')
      check(await turnOf(waiting), 'interrupt: the second turn never ended')
      await settle(500)
      check(!player.clips.some((c) => c.threadId === waiting), 'interrupt: the second reply played over the first one')
      const echoed = player.echoes.length
      const stoppedAt = now()
      player.stop()
      const next = await summaryOf(waiting, 10_000)
      if (check(next, 'interrupt: no next reply after the stop')) {
        metrics.stopToNextAudioMs = round(next!.arrivedAt - stoppedAt)
        await settle(1_500)
        const echo = player.echoes.slice(echoed).find((e) => e.type === 'voice.tts.stop')
        check(echo && echo.at <= next!.arrivedAt, 'interrupt: the forwarded stop did not precede the next reply')
        check(
          !player.clips.some((c) => c.threadId === playing && echo && c.arrivedAt > echo.at),
          'interrupt: the stopped reply sent more audio'
        )
        check(
          player.clips.filter((c) => c.threadId === waiting).every((c) => c.outcome !== 'stopped'),
          'interrupt: the next reply was cut'
        )
        check(!player.clips.some((c) => c.threadId === waiting && c.kind === 'ack'), 'the stale ack played')
      }
      player.stop()
      await settle(1_000)

      // ── 3. Mute ────────────────────────────────────────────────────
      observer = await connect(client.baseUrl, BROWSER_UA, (msg) => {
        if (msg.type === 'voice.tts.mute') observed.push(msg)
      })
      await settle(300)
      const cutByMute = await say('s50 quick long')
      check(await summaryOf(cutByMute), 'mute: the first reply never played')
      const queued = await say('s50 quick long')
      check(await turnOf(queued), 'mute: the second turn never ended')
      await settle(300)
      const echoesBefore = player.echoes.length
      const mutedAt = now()
      player.mute(true)
      await settle(500)
      const whileMuted = await say('s50 quick short')
      check(await turnOf(whileMuted), 'mute: the muted turn never ended')
      await settle(4_000)
      player.mute(false)
      await settle(4_000)
      // A clip already on the wire when the mute left may still land.
      const leaked = player.clips.filter((c) => c.arrivedAt > mutedAt + 250)
      metrics.clipsAfterMute = leaked.length
      check(leaked.length === 0, `mute: ${leaked.length} clips arrived after the mute or as backlog`)
      // The other connection hears the state when it joins, then each change.
      check(
        observed.map((m) => m.muted).join() === 'false,true,false',
        `mute: the other connection got ${JSON.stringify(observed.map((m) => m.muted))}`
      )
      const own = player.echoes.slice(echoesBefore).filter((e) => e.type === 'voice.tts.mute')
      check(
        own.map((e) => e.muted).join() === 'true,false',
        `mute: the sender got ${JSON.stringify(own.map((e) => e.muted))} back`
      )
      const afterUnmute = await say('s50 quick short')
      check(await summaryOf(afterUnmute), 'mute: nothing played after unmuting')
      check(await replyDone(afterUnmute, 20_000), 'mute: the reply after unmuting never finished')
      observer.close()
      await settle(500)

      // ── 4. A silent device ─────────────────────────────────────────
      player.report(false)
      const unheard = await say('s50 quick short')
      check(await summaryOf(unheard), 'silent device: the first reply never arrived')
      const behind = await say('s50 quick short')
      const arrived = await summaryOf(behind, 60_000)
      if (check(arrived, 'silent device: the queue stayed blocked')) {
        const before = player.clips.filter((c) => c.threadId === unheard)
        const lastEnd = Math.max(...before.map((c) => c.endsAt))
        metrics.silentDevice = {
          clipsUnreported: before.length,
          nextReplyAfterAudioEndedMs: round(arrived!.arrivedAt - lastEnd)
        }
        check(arrived!.arrivedAt > lastEnd, 'silent device: the next reply came before the first had played')
        check(
          arrived!.arrivedAt - lastEnd <= SILENT_LIMIT_MS,
          `silent device: the next reply came ${round(arrived!.arrivedAt - lastEnd)} ms after the first had played`
        )
      }
      player.report(true)
      player.stop()

      // ── The wire contract on every clip ────────────────────────────
      check(
        player.clips.every((c) => c.complete),
        'a clip lacked utterance, chunk or durationMs'
      )
      check(
        player.clips.every((c) => Math.abs(c.durationMs - c.wavMs) <= 5),
        'a clip’s durationMs differs from its audio'
      )
      metrics.clips = player.clips.length
    } finally {
      player.mute(false)
      player.stop()
      await settle(300)
      player.dispose()
      observer?.close()
      ws.close()
      for (const id of threads) await client.deleteThread(id).catch(() => {})
    }

    const stats = JSON.stringify(metrics)
    return {
      passed: problems.length === 0,
      summary: problems.length === 0 ? stats : `${problems.join('; ')} | ${stats}`,
      metrics,
      samples: client.samples
    }
  }
}
