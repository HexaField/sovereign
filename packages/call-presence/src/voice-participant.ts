/**
 * An assistant (Hex) in a call, with ears and a voice. Speech-to-text (Parakeet), text-to-speech
 * and the local voice LLM run on this machine. With --sovereign the reply comes from a Sovereign
 * call thread, on whatever harness and model that has, and the voice LLM only words what is not
 * plain speech already;
 * without it the voice LLM writes the reply.
 *
 * Each remote audio track is one person, so each utterance has a speaker.
 * An energy gate cuts utterances; one that names the assistant (or follows its spoken
 * answer to the same person within FOLLOW_UP_MS) starts a turn. The turn may stay silent.
 * The call thread can ask the participant to leave (POST /leave on its local API).
 * With waker input Sovereign reads the call record itself, so nothing is transcribed here.
 * The tile shows the face, a status word and the last captions.
 *
 *   tsx src/voice-participant.ts --world <file> --room <call room> --core <ad4m core dir>
 *     [--seconds 3600] [--log <jsonl>] [--tile-port 5830] [--name Hex] [--owner <name>]
 *     [--sovereign <url> [--harness <profile>] [--model <id>]
 *       [--input stt|waker [--perspective <uuid>] [--record <call record IRI>]]]
 */

import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  addressPattern,
  followUps,
  participantOptions,
  phrases,
  plainSpeech,
  presenceState,
  spokenForm,
  type ChatMessage,
  threadCreateBody,
  whenQuiet
} from './call-options.ts'
import { FRAME_HEIGHT, FRAME_WIDTH } from './frame-id.ts'
import { HtmlTile } from './tile-renderer.ts'
import { createTileServer, listen } from './tile-server.ts'
import { installWebRtc, wrtc } from './webrtc.ts'

const arg = (name: string, fallback?: string): string => {
  const i = process.argv.indexOf(`--${name}`)
  const v = i > 0 ? process.argv[i + 1] : fallback
  if (v === undefined) throw new Error(`--${name} is required`)
  return v
}
const options = participantOptions(process.argv.slice(2))
const NAME = options.name
const said = phrases(options)
const world = JSON.parse(readFileSync(arg('world'), 'utf8')) as {
  url: string
  executor: string
  users: Record<string, { token: string; did: string }>
}
const room = arg('room')
const core = arg('core')
const seconds = Number(arg('seconds', '3600'))
const logFile = arg('log', '/tmp/hex-call-record.jsonl')
const STT_URL = process.env.STT_URL ?? 'http://127.0.0.1:9877/transcribe'
const LLM_URL = process.env.LLM_URL ?? 'http://127.0.0.1:9091/v1/chat/completions'
const TTS_URL = process.env.TTS_URL ?? 'http://127.0.0.1:5813/synthesize'
/** With --sovereign, the call's brain is a Sovereign call thread (tool profile `call`); without it, the LLM directly. */
const SOVEREIGN = options.sovereign ?? null

/** The local API (GET/PUT /tile, PATCH /tile/:id, POST /tile/reset, POST /leave), on 127.0.0.1. */
const TILE_PORT = Number(arg('tile-port', '5830'))

const RATE = 48_000
const CHUNK = 480 // 10 ms
const FPS = 15
const SPEECH_RMS = 700 // int16 RMS above which a 10 ms chunk counts as speech
const END_SILENCE_MS = 700
const MIN_UTTERANCE_MS = 400
const MAX_UTTERANCE_MS = 20_000
/** The longest the voice model may take over one reply. */
const VOICE_MODEL_WITHIN_MS = 10_000
/** The longest the goodbye may hold up a requested leave. */
const LEAVE_WITHIN_MS = 15_000
const turns = followUps(addressPattern(NAME))

const me = world.users[NAME]
if (!me) throw new Error(`the world file has no user "${NAME}"`)
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`)
const record = (entry: Record<string, unknown>) =>
  appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)

installWebRtc()
const audioSource = new wrtc.nonstandard.RTCAudioSource()
const videoSource = new wrtc.nonstandard.RTCVideoSource()
const audioTrack = audioSource.createTrack()
const videoTrack = videoSource.createTrack()

// ---- what is said ----------------------------------------------------------

/** 48 kHz mono int16 waiting to go out, 10 ms at a time. */
let outQueue: Int16Array[] = []
let outLoudness = 0
let status = 'listening'
const captions: string[] = []
const caption = (line: string) => {
  captions.push(line)
  if (captions.length > 6) captions.shift()
}

function parseWav(buf: Buffer): { samples: Int16Array; rate: number } {
  let off = 12
  let rate = 24_000
  let channels = 1
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(off + 10)
      rate = buf.readUInt32LE(off + 12)
    }
    if (id === 'data') {
      const end = Math.min(buf.length, off + 8 + size)
      const all = new Int16Array(
        buf.buffer.slice(buf.byteOffset + off + 8, buf.byteOffset + end - ((end - off - 8) % 2))
      )
      if (channels === 1) return { samples: all, rate }
      const mono = new Int16Array(Math.floor(all.length / channels))
      for (let i = 0; i < mono.length; i++) mono[i] = all[i * channels]
      return { samples: mono, rate }
    }
    off += 8 + size + (size % 2)
  }
  throw new Error('no data chunk in the TTS reply')
}

function resampleTo48k(src: Int16Array, rate: number): Int16Array {
  if (rate === RATE) return src
  const ratio = rate / RATE
  const out = new Int16Array(Math.floor(src.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio
    const i0 = Math.floor(x)
    const i1 = Math.min(src.length - 1, i0 + 1)
    out[i] = Math.round(src[i0] + (src[i1] - src[i0]) * (x - i0))
  }
  return out
}

/** Replies being synthesized: not yet in `outQueue`. */
let synthesizing = 0

/** `say` in a `synthesizing` window: `prepare` makes the words, then they are synthesized and queued. */
async function speak(prepare: string | (() => Promise<string>)): Promise<void> {
  synthesizing++
  try {
    const text = typeof prepare === 'string' ? prepare : await prepare()
    if (!text) return
    const res = await fetch(TTS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text })
    })
    if (!res.ok) throw new Error(`TTS ${res.status}`)
    const { samples, rate } = parseWav(Buffer.from(await res.arrayBuffer()))
    const pcm = resampleTo48k(samples, rate)
    for (let i = 0; i + CHUNK <= pcm.length; i += CHUNK) outQueue.push(pcm.slice(i, i + CHUNK))
    status = 'speaking'
  } finally {
    synthesizing--
  }
}

/** One 10 ms chunk per tick on a fixed clock: speech when queued, silence otherwise. */
function startAudioPump(): void {
  const silence = new Int16Array(CHUNK)
  const t0 = performance.now()
  let sent = 0
  setInterval(() => {
    const due = Math.floor((performance.now() - t0) / 10)
    for (; sent < due; sent++) {
      const chunk = outQueue.shift() ?? silence
      if (chunk !== silence) {
        let sum = 0
        for (const s of chunk) sum += s * s
        outLoudness = Math.min(1, Math.sqrt(sum / CHUNK) / 6000)
      } else {
        outLoudness *= 0.9
        if (status === 'speaking' && outQueue.length === 0) status = 'listening'
      }
      audioSource.onData({
        samples: chunk,
        sampleRate: RATE,
        bitsPerSample: 16,
        channelCount: 1,
        numberOfFrames: CHUNK
      })
    }
  }, 10)
}

/** The tile is a headless Chromium page (see tile-renderer.ts); the loop feeds it the live signals and sends what it paints. */
let tile: HtmlTile | null = null
/** The base URL of the tile edit API, given to the call thread. */
let tileUrl = ''
async function startVideo(): Promise<void> {
  tile = await HtmlTile.launch()
  const live = tile
  const server = createTileServer(live, () => void leaveWhenSaid())
  tileUrl = `http://127.0.0.1:${await listen(server, TILE_PORT)}`
  log(`tile edit API on ${tileUrl}/tile`)
  let last = ''
  setInterval(() => {
    const loud = Math.round(outLoudness * 1000) / 1000
    const key = `${loud}|${status}|${captions.join('\n')}`
    if (key === last) return
    last = key
    live.setSignals({ loud, state: status as 'listening' | 'thinking' | 'speaking', captions: [...captions] })
  }, 1000 / 30)
  live.startVideo((data) => {
    videoSource.onFrame({
      width: FRAME_WIDTH,
      height: FRAME_HEIGHT,
      data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength)
    })
  }, FPS)
  process.on('exit', () => server.close())
}

// ---- what is heard ---------------------------------------------------------

const transcript: { speaker: string; text: string }[] = []
let busy = false

function wav(pcm: Int16Array, rate: number): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.byteLength, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.byteLength, 40)
  return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)])
}

async function transcribe(pcm: Int16Array, rate: number): Promise<string> {
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(wav(pcm, rate))], { type: 'audio/wav' }), 'utterance.wav')
  const res = await fetch(STT_URL, { method: 'POST', body: form })
  if (!res.ok) throw new Error(`STT ${res.status}`)
  return ((await res.json()) as { text: string }).text.trim()
}

/** One completion of the local voice model, reasoning off. */
async function voiceModel(
  messages: Array<ChatMessage | { role: 'assistant'; content: string }>,
  temperature: number,
  maxTokens: number
): Promise<{ text: string; cutShort: boolean }> {
  const res = await fetch(LLM_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(VOICE_MODEL_WITHIN_MS),
    body: JSON.stringify({
      model: 'qwen3-8b',
      temperature,
      max_tokens: maxTokens,
      chat_template_kwargs: { enable_thinking: false },
      messages
    })
  })
  if (!res.ok) throw new Error(`LLM ${res.status}`)
  const body = (await res.json()) as { choices: { message: { content: string }; finish_reason: string }[] }
  const [choice] = body.choices
  return { text: choice.message.content, cutShort: choice.finish_reason === 'length' }
}

async function reply(): Promise<string> {
  // The call as chat turns: the assistant's lines are the assistant's, everyone else's are user turns named by
  // speaker, and the newest line is last. One block with "reply to X" made the model repeat its
  // first answer to every later line.
  const turns: { role: 'user' | 'assistant'; content: string }[] = []
  for (const t of transcript.slice(-12)) {
    const role = t.speaker === NAME ? 'assistant' : 'user'
    const content = role === 'user' ? `${t.speaker}: ${t.text}` : t.text
    const prev = turns[turns.length - 1]
    if (prev?.role === role) prev.content += `\n${content}`
    else turns.push({ role, content })
  }
  if (turns[0]?.role === 'assistant') turns.shift()
  const answer = await voiceModel([{ role: 'system', content: said.system }, ...turns], 0.6, 160)
  return plainSpeech(answer.text)
}

/** The call thread writes for a reader (it may use markdown); what is not plain speech goes to the
 *  voice model to word. */
const inSpeech = (text: string): Promise<string> =>
  spokenForm(
    text,
    async (messages) => {
      const rewrite = await voiceModel(messages, 0.2, 200)
      if (rewrite.cutShort) throw new Error('rewrite cut short')
      return rewrite.text
    },
    (e) => log(`spoken form failed, speaking the reply as written: ${e.message}`)
  )

// ---- the call thread (Sovereign) -------------------------------------------

let callThread: string | null = null

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${SOVEREIGN}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
  return res.status === 204 ? null : res.json().catch(() => null)
}

/** The thread is running a turn: what it will say may still be on its way. */
let turnRunning = false

/** When what is queued to go out has been heard. */
const heardBy = () => Date.now() + outQueue.length * 10

/** Speak each assistant message of the call thread as it arrives: answers to addressed lines and presence's answers alike. */
async function followThread(id: string): Promise<void> {
  const res = await fetch(`${SOVEREIGN}/api/threads/${id}/events`)
  if (!res.ok || !res.body) throw new Error(`events: ${res.status}`)
  const decoder = new TextDecoder()
  let buffer = ''
  let lastSpoken = ''
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(part, { stream: true })
    let end: number
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const event = /^event: (.*)$/m.exec(block)?.[1]
      const data = /^data: (.*)$/m.exec(block)?.[1]
      if (!event || !data) continue
      const payload = JSON.parse(data)
      if (event === 'stream' && !payload.replay) {
        const written = String(payload.text ?? '').trim()
        if (!plainSpeech(written) || written === lastSpoken) continue
        lastSpoken = written
        const heard = turns.answering()
        speak(async () => {
          const text = await inSpeech(written)
          log(`${NAME}: ${text}`)
          record({ kind: 'said', text, written })
          caption(`${NAME}: ${text}`)
          transcript.push({ speaker: NAME, text })
          return text
        })
          .then(() => heard(heardBy()))
          .catch((e) => log(`speak failed: ${(e as Error).message}`))
      } else if (event === 'status') {
        turnRunning = payload.status !== 'idle'
        if (!turnRunning) {
          turns.ended()
          // A turn that said nothing.
          if (status === 'thinking' && synthesizing === 0) status = 'listening'
        } else if (payload.status === 'working' && status !== 'speaking') status = 'thinking'
      } else if (event === 'error') {
        log(`thread error: ${data.slice(0, 200)}`)
        if (status === 'thinking') status = 'listening'
      }
    }
  }
}

/** Create the call thread and speak what it says. Returns the harness and input the server gave it. */
async function startCallThread(): Promise<{ harness?: string; listen?: { mode: string } }> {
  const created = await api('POST', '/api/threads', threadCreateBody(options, room, tileUrl))
  callThread = created.thread.id as string
  log(`call thread ${callThread}`)
  record({ kind: 'thread', id: callThread })
  const loop = () =>
    followThread(callThread!)
      .catch((e) => log(`events ended: ${(e as Error).message}`))
      .finally(() => {
        if (callThread) setTimeout(loop, 1000)
      })
  loop()
  return created.thread
}

async function endCallThread(): Promise<void> {
  const id = callThread
  callThread = null
  if (id) await api('DELETE', `/api/threads/${id}`).catch((e) => log(`end thread: ${(e as Error).message}`))
}

async function onUtterance(speaker: string, pcm: Int16Array, rate: number): Promise<void> {
  const text = await transcribe(pcm, rate)
  if (!text) return
  const last = transcript[transcript.length - 1]
  if (last && last.speaker === speaker && last.text === text) return
  log(`${speaker}: ${text}`)
  transcript.push({ speaker, text })
  record({ kind: 'heard', speaker, text })
  caption(`${speaker}: ${text}`)
  const addressed = turns.startsTurn(speaker, text, Date.now())
  if (callThread) {
    // Every line is context; an addressed one starts a turn, whose reply arrives on the event stream.
    if (addressed) {
      status = 'thinking'
      turns.addressed(speaker)
    }
    await api('POST', '/api/chat/send', {
      threadId: callThread,
      message: `${speaker}: ${text}`,
      ...(addressed ? {} : { contextOnly: true })
    })
    return
  }
  if (!addressed) return
  if (busy) return
  busy = true
  turns.addressed(speaker)
  status = 'thinking'
  try {
    const answer = await reply()
    log(`${NAME}: ${answer}`)
    transcript.push({ speaker: NAME, text: answer })
    record({ kind: 'said', text: answer })
    caption(`${NAME}: ${answer}`)
    const heard = turns.answering()
    await speak(answer)
    heard(heardBy())
  } catch (e) {
    log(`reply failed: ${(e as Error).message}`)
    status = 'listening'
  } finally {
    busy = false
  }
}

/** Cuts one person's audio into utterances with an energy gate. */
function listener(speaker: string) {
  let buf: Int16Array[] = []
  let speechMs = 0
  let silenceMs = 0
  let rate = RATE
  return ({ samples, sampleRate, channelCount }: { samples: Int16Array; sampleRate: number; channelCount: number }) => {
    rate = sampleRate
    let mono = samples
    if (channelCount > 1) {
      mono = new Int16Array(samples.length / channelCount)
      for (let i = 0; i < mono.length; i++) mono[i] = samples[i * channelCount]
    }
    // It does not listen while it speaks: the far end's echo cancellation is not ours to trust.
    if (status === 'speaking') {
      buf = []
      speechMs = 0
      return
    }
    const ms = (mono.length / rate) * 1000
    let sum = 0
    for (const s of mono) sum += s * s
    const loud = Math.sqrt(sum / mono.length) > SPEECH_RMS
    if (loud) {
      speechMs += ms
      silenceMs = 0
      buf.push(new Int16Array(mono))
    } else if (buf.length) {
      silenceMs += ms
      buf.push(new Int16Array(mono))
    }
    const total = buf.length * ms
    if (buf.length && (silenceMs >= END_SILENCE_MS || total >= MAX_UTTERANCE_MS)) {
      const parts = buf
      buf = []
      silenceMs = 0
      const enough = speechMs >= MIN_UTTERANCE_MS
      speechMs = 0
      if (!enough) return
      const pcm = new Int16Array(parts.reduce((n, p) => n + p.length, 0))
      let o = 0
      for (const p of parts) {
        pcm.set(p, o)
        o += p.length
      }
      onUtterance(speaker, pcm, rate).catch((e) => log(`utterance failed: ${(e as Error).message}`))
    }
  }
}

// ---- the call --------------------------------------------------------------

const { Ad4mClient } = await import(pathToFileURL(`${core}/lib/index.js`).href)
const client = new Ad4mClient(world.executor, me.token)
const names = new Map<string, string>()
async function nameOf(did: string): Promise<string> {
  if (names.has(did)) return names.get(did)!
  let name = `someone ${did.slice(-4)}`
  try {
    const agent = await client.agent.byDID(did)
    const links = agent?.perspective?.links ?? []
    const found = links.find((l: any) => /name|username/i.test(l.data?.predicate ?? ''))
    const raw = found?.data?.target as string | undefined
    if (raw) name = decodeURIComponent(raw.replace(/^literal:(\/\/)?string:/, ''))
  } catch {}
  names.set(did, name)
  return name
}

const perspective = (await client.perspective.all()).find((p: any) => p.sharedUrl === world.url)
if (!perspective) throw new Error(`${NAME} is not in this space`)
const proxy = perspective.getNeighbourhoodProxy()
const sfuConfig = await proxy.sfuConfig(world.url)
const session = await proxy.createSession(room, {
  neighbourhoodUrl: world.url,
  topology: sfuConfig.mode === 'mesh' ? 'mesh' : 'auto',
  sfuConfig
})
const sinks = new Map<string, any>()

/** Waker input: Sovereign reads the call record, so no audio is taken here. */
let transcribeHere = true

async function attach(): Promise<void> {
  if (!transcribeHere) return
  // Every audio track of every person: a stale session's track sends nothing, and the same words
  // heard twice (one person, two live tracks) are dropped in onUtterance.
  const live = new Set<string>()
  for (const p of session.participants as { agentDid: string; stream: MediaStream }[]) {
    if (p.agentDid === me.did) continue
    for (const track of p.stream.getAudioTracks()) {
      live.add(track.id)
      if (sinks.has(track.id)) continue
      const speaker = await nameOf(p.agentDid)
      const sink = new wrtc.nonstandard.RTCAudioSink(track)
      sink.ondata = listener(speaker)
      sinks.set(track.id, sink)
      log(`listening to ${speaker} (track ${track.id.slice(0, 8)})`)
    }
  }
  for (const [id, sink] of sinks)
    if (!live.has(id)) {
      sink.stop()
      sinks.delete(id)
    }
}
for (const ev of ['participant-joined', 'participant-updated', 'stream-added', 'participant-left'])
  session.on(ev, () => void attach())

startAudioPump()
await startVideo()
const thread = SOVEREIGN ? await startCallThread() : null
transcribeHere = thread?.listen?.mode !== 'waker'
await session.join(new wrtc.MediaStream([audioTrack, videoTrack]))
await attach()
log(`joined ${room}`)
record({ kind: 'joined', room })
// WE shows this participant only while its presence holds the call; beat it as WE does, every 5 s.
const PRESENCE_BEAT_MS = 5_000
const beat = (inCall: boolean) =>
  proxy
    .sendBroadcastU({
      links: [
        {
          source: JSON.stringify({ v: 1, state: presenceState(me.did, room, world.url, inCall) }),
          predicate: 'we://ephemeral/presence',
          target: '*'
        }
      ]
    })
    .catch((e: unknown) => log(`presence beat failed: ${e}`))
void beat(true)
const presenceTimer = setInterval(() => void beat(true), PRESENCE_BEAT_MS)
caption(`Say "${NAME}" to talk to me.`)
const allLocal = transcribeHere && (!thread || thread.harness === 'local')
setTimeout(() => void speak(said.greeting(allLocal)), 2000)

const leave = async () => {
  record({ kind: 'left' })
  clearInterval(presenceTimer)
  await beat(false)
  await endCallThread()
  try {
    await session.leave?.()
  } catch {}
  try {
    await session.destroy?.()
  } catch {}
  await tile?.close()
  process.exit(0)
}
let leaveAsked = false
/** The call thread asked to leave: first let the goodbye be written, synthesized and played. */
async function leaveWhenSaid(): Promise<void> {
  if (leaveAsked) return
  leaveAsked = true
  log('asked to leave')
  await whenQuiet(() => !turnRunning && synthesizing === 0 && outQueue.length === 0, LEAVE_WITHIN_MS)
  await leave()
}

process.on('SIGTERM', leave)
process.on('SIGINT', leave)
setTimeout(leave, seconds * 1000)
