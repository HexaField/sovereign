#!/usr/bin/env -S npx tsx
// Mock LLM API — implements Anthropic /v1/messages AND OpenAI-compatible
// /v1/chat/completions, both with SSE streaming.
//
// Returns scripted responses keyed by scenario. The Claude Code SDK sends
// standard Anthropic message requests; the local-llm backend's inference
// client sends OpenAI chat-completion requests instead. Both formats share
// the same scripts registry (`planResponse`), so a single `/mock/script`
// call drives either caller — this server just speaks each provider's own
// wire protocol back (Anthropic SSE events vs OpenAI chat.completion.chunk).
//
// Environment:
//   PORT          — listen port (default 8900)
//   MOCK_VERBOSE  — set to "1" for request logging

import http from 'node:http'
import https from 'node:https'
import { execSync } from 'node:child_process'
import fs from 'node:fs'

const PORT = Number(process.env.PORT ?? 8900)
const TLS_PORT = Number(process.env.TLS_PORT ?? 443)
const VERBOSE = process.env.MOCK_VERBOSE === '1'

// ── Request log (for assertions) ────────────────────────────────────
interface LogEntry {
  timestamp: number
  model: string
  messages: unknown[]
  tools?: unknown[]
  system?: string
  /** Distinguishes Anthropic /v1/messages requests from OpenAI-compatible
   *  /v1/chat/completions requests, so scenarios can isolate local-llm
   *  traffic from Claude Code SDK traffic in the shared log. */
  format?: 'anthropic' | 'openai'
}
const requestLog: LogEntry[] = []

// ── Mock transcription state (STT wind-tunnel) ─────────────────────
let mockTranscript = 'mock transcription'

// ── Timed voice mode (speech wind tunnel) ───────────────────────────
// Off by default, so every reply is instant. `POST /mock/voice-timing`
// turns it on until the next reset: the OpenAI endpoint then takes the time a
// local voice model takes, and the TTS endpoints the time a GPU TTS server
// takes. The defaults are measurements of such a pair.

interface VoiceTiming {
  /** LLM prompt processing and decode speed, in tokens (4 characters) a second. */
  promptTokensPerSec: number
  decodeTokensPerSec: number
  /** Speech in a synthesised word. */
  msPerWord: number
  /** Streamed synthesis: no chunk leaves before this, whatever the text length. */
  firstChunkMs: number
  /** Synthesis time over audio time. */
  rtf: number
  /** Audio in the first streamed chunk, and in each later one. */
  firstChunkAudioMs: number
  chunkAudioMs: number
  /** Whole-clip synthesis: a fixed cost on top of `rtf` × audio. */
  clipOverheadMs: number
}

const MEASURED_VOICE_TIMING: VoiceTiming = {
  promptTokensPerSec: 1130,
  decodeTokensPerSec: 41,
  msPerWord: 260,
  firstChunkMs: 670,
  rtf: 0.25,
  firstChunkAudioMs: 1200,
  chunkAudioMs: 2000,
  clipOverheadMs: 200
}

let voiceTiming: VoiceTiming | null = null

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

/** The audio lengths a streamed synthesis of `totalMs` of speech is cut into:
 *  a short first chunk, then even ones; a tail under 600 ms joins the chunk
 *  before it. */
function streamChunkLengths(totalMs: number, timing: VoiceTiming): number[] {
  const lengths = [Math.min(totalMs, timing.firstChunkAudioMs)]
  for (let left = totalMs - lengths[0]; left > 0; left -= lengths[lengths.length - 1]) {
    lengths.push(left < timing.chunkAudioMs + 600 ? left : timing.chunkAudioMs)
  }
  return lengths
}

// ── Scripted response registry ──────────────────────────────────────
// Scripts are keyed by a matcher function over the last user message.
// First match wins. Default: echo the user message back.

interface Script {
  match: (lastUserMessage: string, messages: any[]) => boolean
  respond: (lastUserMessage: string, messages: any[], model: string) => ResponsePlan
  /** Fire at most once, then fall through (e.g. a tool_use that must not loop
   *  when the follow-up turn still carries the matching text in its history). */
  once?: boolean
  fired?: boolean
  /** Only fire on turns that actually offer tools. A tool_use reply is
   *  meaningless on the SDK's auxiliary, tool-less calls (title generation,
   *  structured-output probes) — and firing there would waste a `once` shot on
   *  a turn that ignores the tool_use. */
  needsTools?: boolean
}

interface ResponsePlan {
  text?: string
  toolUse?: { id: string; name: string; input: Record<string, unknown> }
  stopReason?: 'end_turn' | 'tool_use'
  /** Hold the SSE stream open for this many ms before sending events. */
  delayMs?: number
}

const scripts: Script[] = []

/** Register a response script. First match wins. */
export function addScript(script: Script) {
  scripts.push(script)
}

/** Tool calls the model has made since the user prompt matching `pattern`; undefined without such a prompt. */
function toolCallsSince(messages: any[], pattern: RegExp): number | undefined {
  const blocks = (m: any): any[] => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }])
  let done = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant') done += blocks(m).filter((b) => b.type === 'tool_use').length
    else if (blocks(m).some((b) => b.type === 'text' && pattern.test(b.text ?? ''))) return done
  }
  return undefined
}

function planResponse(userMsg: string, messages: any[], model: string, hasTools: boolean): ResponsePlan {
  for (const s of scripts) {
    if (s.once && s.fired) continue
    if (s.needsTools && !hasTools) continue
    if (s.match(userMsg, messages)) {
      s.fired = true
      return s.respond(userMsg, messages, model)
    }
  }
  // Default: echo
  return { text: `[mock] echo: ${userMsg}`, stopReason: 'end_turn' }
}

// ── SSE streaming helpers ───────────────────────────────────────────

function sseWrite(res: http.ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

function streamResponse(res: http.ServerResponse, plan: ResponsePlan, model: string) {
  const messageId = `msg_mock_${Date.now()}`

  // message_start
  sseWrite(res, 'message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    }
  })

  if (plan.toolUse) {
    // Tool use content block
    sseWrite(res, 'content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: plan.toolUse.id, name: plan.toolUse.name, input: {} }
    })

    const inputJson = JSON.stringify(plan.toolUse.input)
    sseWrite(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: inputJson }
    })

    sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
  }

  if (plan.text) {
    const blockIndex = plan.toolUse ? 1 : 0

    sseWrite(res, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'text', text: '' }
    })

    // Stream text in chunks for realism
    const chunkSize = 20
    for (let i = 0; i < plan.text.length; i += chunkSize) {
      const chunk = plan.text.slice(i, i + chunkSize)
      sseWrite(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: chunk }
      })
    }

    sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex })
  }

  // message_delta + message_stop
  sseWrite(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: plan.stopReason ?? 'end_turn', stop_sequence: null },
    usage: { output_tokens: Math.ceil((plan.text?.length ?? 10) / 4) }
  })

  sseWrite(res, 'message_stop', { type: 'message_stop' })
}

// ── OpenAI-compatible helpers (local-llm backend) ───────────────────
// Mirrors the Anthropic SSE plumbing above, but speaks the OpenAI
// chat.completion.chunk wire format: bare `data: {...}` lines (no
// `event:` line) terminated by a literal `data: [DONE]`.

/** Flatten OpenAI message content — either a raw string, or an array of
 *  parts (text / image_url / etc.); text parts joined, others ignored. */
function openAiContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text as string)
      .join('\n')
  }
  return ''
}

/** Extract the last user message's text from an OpenAI `messages` array. */
function extractOpenAiLastUserText(messages: any[]): string {
  const lastMsg = messages.filter((m: any) => m?.role === 'user').pop()
  return lastMsg ? openAiContentText(lastMsg.content) : ''
}

/** OpenAI carries the system prompt as a `role: 'system'` message rather
 *  than Anthropic's top-level `system` field — extract it the same way so
 *  logged entries stay comparable across both formats. */
function extractOpenAiSystemText(messages: any[]): string | undefined {
  const sysMsg = messages.find((m: any) => m?.role === 'system')
  if (!sysMsg) return undefined
  const text = openAiContentText(sysMsg.content)
  return text || undefined
}

function sseDataWrite(res: http.ServerResponse, data: unknown) {
  res.write(`data: ${JSON.stringify(data)}\n\n`)
}

/** When the pieces of a timed completion leave: the prompt is processed first,
 *  then one token every `tokenMs`. */
interface Pace {
  promptMs: number
  tokenMs: number
}

async function streamOpenAiResponse(
  res: http.ServerResponse,
  plan: ResponsePlan,
  model: string,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
  pace?: Pace
) {
  const startedAt = Date.now()
  const chatId = `chatcmpl-mock-${startedAt}`
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    sseDataWrite(res, {
      id: chatId,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }]
    })

  // 1. Role-announcing first chunk.
  chunk({ role: 'assistant', content: '' })

  // 2. Tool call — one chunk announces id/name, a second carries the
  //    (already-complete) arguments string. Real providers may split
  //    arguments across more deltas, but a single follow-up chunk satisfies
  //    the client's incremental accumulator just as well.
  if (plan.toolUse) {
    chunk({
      tool_calls: [
        { index: 0, id: plan.toolUse.id, type: 'function', function: { name: plan.toolUse.name, arguments: '' } }
      ]
    })
    chunk({
      tool_calls: [{ index: 0, function: { arguments: JSON.stringify(plan.toolUse.input) } }]
    })
  }

  // 3. Text content, streamed in fixed-size chunks for realism: all at once,
  //    or one token at a time at the paced speed.
  if (plan.text) {
    const chunkSize = pace ? 4 : 20
    for (let i = 0; i < plan.text.length; i += chunkSize) {
      if (pace) {
        // Timed from the start of the request, so timer lag never adds up.
        await sleep(startedAt + pace.promptMs + (i / chunkSize + 1) * pace.tokenMs - Date.now())
        if (res.destroyed) return
      }
      chunk({ content: plan.text.slice(i, i + chunkSize) })
    }
  }

  // 4. Final chunk carries finish_reason; [DONE] terminates the stream.
  chunk({}, plan.toolUse ? 'tool_calls' : 'stop')
  // 5. With stream_options.include_usage, a last chunk carries usage and no choices.
  if (usage) sseDataWrite(res, { id: chatId, object: 'chat.completion.chunk', model, choices: [], usage })
  res.write('data: [DONE]\n\n')
}

// ── HTTP server ─────────────────────────────────────────────────────

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

/** A real 1x1 PNG: what the image stub returns. */
const STUB_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
/** Requests the image stub got, newest last. */
const imageRequests: Array<{ route: string; contentType: string; authorization: string; body: string }> = []

const server = http.createServer(async (req, res) => {
  // Guard against prematurely-aborted requests (ECONNRESET from SDK
  // interrupt/abort). Track whether the *response* socket has gone away
  // — that's the only reliable signal the client disconnected early.
  // `req.on('close')` fires on every completed request in Node 22 and
  // must NOT set aborted unconditionally.
  let aborted = false
  res.on('close', () => {
    if (!res.writableFinished) aborted = true
  })
  req.on('error', () => {
    aborted = true
  })

  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`)

  // Health
  if (url.pathname === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', requests: requestLog.length }))
    return
  }

  // ── Claude CLI probe endpoints ──────────────────────────────────────
  // The claude binary sends HEAD/GET /api/hello to ANTHROPIC_BASE_URL as
  // a readiness check before making Messages API calls. A 404 here makes
  // the binary treat the API as unreachable and give up.
  if (url.pathname === '/api/hello') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    res.end(JSON.stringify({ status: 'ok' }))
    return
  }

  // OAuth / auth stubs — the claude CLI may probe these on startup.
  // Return minimal valid responses so the binary proceeds to API calls.
  if (url.pathname === '/oauth/token' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ access_token: 'mock-token', token_type: 'bearer', expires_in: 86400 }))
    return
  }

  // Auth info / whoami stubs
  if (url.pathname === '/v1/organizations' || url.pathname === '/api/organizations') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [] }))
    return
  }

  // Settings / feature flags
  if (url.pathname.startsWith('/api/settings') || url.pathname.startsWith('/api/features')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({}))
    return
  }

  // Request log (for test assertions)
  if (url.pathname === '/mock/log' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(requestLog))
    return
  }

  // Clear log
  if (url.pathname === '/mock/log' && req.method === 'DELETE') {
    requestLog.length = 0
    res.writeHead(204)
    res.end()
    return
  }

  // Register script (for dynamic test setup)
  // Accepts: { pattern, response, toolUse, delayMs, repeat }
  if (url.pathname === '/mock/script' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req))
    const pattern = new RegExp(body.pattern, 'i')
    // `repeat` makes one long turn: the tool call is answered that many times, to
    // the prompt and then to each result, and only then comes the text reply.
    if (body.repeat) {
      addScript({
        match: (_msg, messages) => toolCallsSince(messages, pattern) !== undefined,
        respond: (_msg, messages) => {
          const done = toolCallsSince(messages, pattern)!
          if (done >= body.repeat) return { text: body.response, stopReason: 'end_turn', delayMs: body.delayMs }
          return {
            toolUse: { ...body.toolUse, id: `${body.toolUse.id}_${done}` },
            stopReason: 'tool_use'
          }
        },
        needsTools: true
      })
    } else {
      addScript({
        match: (msg) => pattern.test(msg),
        respond: () => ({
          text: body.response ?? body.text,
          toolUse: body.toolUse,
          stopReason: body.toolUse ? 'tool_use' : 'end_turn',
          delayMs: body.delayMs
        }),
        once: body.once === true,
        // A tool_use reply makes most sense on a turn that offers tools.
        // Scenarios can override with explicit `needsTools: false` to force
        // the script to fire on the SDK's initial (tool-less) request — the
        // SDK's built-in tools (Bash, Read, etc.) execute regardless.
        needsTools: body.needsTools !== undefined ? !!body.needsTools : !!body.toolUse
      })
    }
    res.writeHead(201, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ registered: true }))
    return
  }

  // Reset all per-scenario state. The runner calls this before every
  // scenario so scripts, log entries, and the canned transcript never leak
  // into the next one.
  if (url.pathname === '/mock/reset' && req.method === 'POST') {
    scripts.length = 0
    requestLog.length = 0
    mockTranscript = 'mock transcription'
    voiceTiming = null
    res.writeHead(204)
    res.end()
    return
  }

  // Timed voice mode, on until the next reset. The body overrides single
  // values of the measured defaults.
  if (url.pathname === '/mock/voice-timing' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)) || '{}')
    voiceTiming = { ...MEASURED_VOICE_TIMING, ...body }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(voiceTiming))
    return
  }

  // Clear scripts
  if (url.pathname === '/mock/scripts' && req.method === 'DELETE') {
    scripts.length = 0
    res.writeHead(204)
    res.end()
    return
  }

  // ── Mock transcription endpoint (STT wind-tunnel) ─────────────────
  // Accepts multipart audio (any content) and returns a canned transcript.
  // Configure via POST /mock/transcribe-script { text: "..." }.
  if (url.pathname === '/mock/transcribe-script' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req))
    mockTranscript = body.text ?? 'mock transcription'
    if (VERBOSE) console.log(`[mock-llm] transcribe script set: "${mockTranscript}"`)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
    return
  }

  if (url.pathname === '/mock/transcribe' && req.method === 'POST') {
    // Consume the multipart body (we don't parse it — just drain)
    await readBody(req)
    if (VERBOSE) console.log(`[mock-llm] transcribe → "${mockTranscript}"`)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ text: mockTranscript }))
    return
  }

  // ── Mock TTS endpoints (voice-response wind-tunnel) ────────────────
  // Returns a minimal valid WAV file (silence) so the voice pipeline
  // exercises the full encode→transmit→decode path without needing a
  // real TTS model. The WAV header matches PCM_16, 24kHz mono.

  /** Generate a silent WAV buffer of `durationMs` milliseconds. */
  function silentWav(durationMs: number): Buffer {
    const sampleRate = 24000
    const numSamples = Math.floor((sampleRate * durationMs) / 1000)
    const dataSize = numSamples * 2 // 16-bit = 2 bytes per sample
    const buf = Buffer.alloc(44 + dataSize) // WAV header + PCM data (zeros = silence)
    // RIFF header
    buf.write('RIFF', 0)
    buf.writeUInt32LE(36 + dataSize, 4)
    buf.write('WAVE', 8)
    // fmt sub-chunk
    buf.write('fmt ', 12)
    buf.writeUInt32LE(16, 16) // sub-chunk size
    buf.writeUInt16LE(1, 20) // PCM format
    buf.writeUInt16LE(1, 22) // mono
    buf.writeUInt32LE(sampleRate, 24)
    buf.writeUInt32LE(sampleRate * 2, 28) // byte rate
    buf.writeUInt16LE(2, 32) // block align
    buf.writeUInt16LE(16, 34) // bits per sample
    // data sub-chunk
    buf.write('data', 36)
    buf.writeUInt32LE(dataSize, 40)
    // PCM data stays zero-filled (silence)
    return buf
  }

  // POST /synthesize — single WAV response (matches qwen-tts API)
  if (url.pathname === '/synthesize' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req))
    const text = body.text ?? ''
    const timing = voiceTiming
    // ~100ms of silence per word, minimum 200ms; timed, the measured length.
    const wordCount = text.split(/\s+/).filter(Boolean).length
    const durationMs = Math.max(200, wordCount * (timing?.msPerWord ?? 100))
    const wav = silentWav(durationMs)
    if (timing) await sleep(timing.clipOverheadMs + durationMs * timing.rtf)
    if (aborted) return
    if (VERBOSE) console.log(`[mock-llm] synthesize "${text.slice(0, 40)}..." → ${durationMs}ms silence`)
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'X-RTF': '0.001',
      'X-Audio-Duration-Seconds': String(durationMs / 1000)
    })
    res.end(wav)
    return
  }

  // POST /synthesize/stream — NDJSON streaming (matches qwen-tts streaming API):
  // one chunk per sentence at once, or in timed mode chunks of audio, each when
  // that much would have been synthesised.
  if (url.pathname === '/synthesize/stream' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req))
    const text = (body.text ?? '').trim()
    const timing = voiceTiming
    if (timing) {
      const startedAt = Date.now()
      const words = text.split(/\s+/).filter(Boolean).length
      const lengths = streamChunkLengths(Math.max(200, words * timing.msPerWord), timing)
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
      let audioMs = 0
      for (const [index, durationMs] of lengths.entries()) {
        audioMs += durationMs
        await sleep(startedAt + Math.max(timing.firstChunkMs, audioMs * timing.rtf) - Date.now())
        if (aborted || res.destroyed) return
        res.write(
          JSON.stringify({
            index,
            total: lengths.length,
            sentence: text,
            audio: silentWav(durationMs).toString('base64'),
            durationMs,
            rtf: timing.rtf,
            done: index === lengths.length - 1
          }) + '\n'
        )
      }
      res.end()
      return
    }
    // Split on sentence boundaries
    const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean)
    const total = sentences.length || 1
    if (VERBOSE) console.log(`[mock-llm] synthesize/stream "${text.slice(0, 40)}..." → ${total} sentence(s)`)

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson',
      'X-Sentence-Count': String(total)
    })

    for (let i = 0; i < (sentences.length || 1); i++) {
      const sentence = sentences[i] ?? text
      const wordCount = sentence.split(/\s+/).filter(Boolean).length
      const durationMs = Math.max(200, wordCount * 100)
      const wav = silentWav(durationMs)
      const chunk =
        JSON.stringify({
          index: i,
          total,
          sentence,
          audio: wav.toString('base64'),
          durationMs,
          rtf: 0.001,
          done: i === total - 1
        }) + '\n'
      res.write(chunk)
    }
    res.end()
    return
  }

  // GET /health — TTS health endpoint
  if (url.pathname === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', model: 'mock-tts', uptime_s: process.uptime() }))
    return
  }

  // ── Messages API ──────────────────────────────────────────────────
  if (url.pathname === '/v1/messages' && req.method === 'POST') {
    let bodyStr: string
    try {
      bodyStr = await readBody(req)
    } catch {
      // Client disconnected (ECONNRESET) — nothing to respond to.
      if (!res.headersSent) res.destroy()
      return
    }
    if (aborted) {
      if (!res.headersSent) res.destroy()
      return
    }

    let body: any
    try {
      body = JSON.parse(bodyStr)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'invalid json' }))
      return
    }

    const model = body.model ?? 'claude-sonnet-4-20250514'
    const messages = body.messages ?? []
    const lastMsg = messages.filter((m: any) => m.role === 'user').pop()
    const lastUserText =
      typeof lastMsg?.content === 'string'
        ? lastMsg.content
        : Array.isArray(lastMsg?.content)
          ? lastMsg.content
              .filter((b: any) => b.type === 'text')
              .map((b: any) => b.text)
              .join('\n')
          : ''

    // Log the request
    requestLog.push({
      timestamp: Date.now(),
      model,
      messages,
      tools: body.tools,
      // The Claude Code SDK sends `system` as an array of text blocks.
      system:
        typeof body.system === 'string'
          ? body.system
          : Array.isArray(body.system)
            ? body.system.map((b: { text?: string }) => b?.text ?? '').join('\n')
            : undefined,
      format: 'anthropic'
    })

    if (VERBOSE) {
      console.log(`[mock-llm] ${req.method} ${url.pathname} model=${model} user="${lastUserText.slice(0, 80)}"`)
    }

    // Streaming response
    if (body.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })

      const plan = planResponse(lastUserText, messages, model, Array.isArray(body.tools) && body.tools.length > 0)

      // Hold the stream open if the script requests a delay.
      // Bail early if the client disconnects (restart mid-stream).
      if (plan.delayMs && plan.delayMs > 0) {
        let aborted = false
        req.on('close', () => {
          aborted = true
        })
        await new Promise<void>((resolve) => setTimeout(resolve, plan.delayMs))
        if (aborted || res.destroyed) {
          res.end()
          return
        }
      }

      streamResponse(res, plan, model)
      res.end()
      return
    }

    // Non-streaming response (rare but handle it)
    const plan = planResponse(lastUserText, messages, model, Array.isArray(body.tools) && body.tools.length > 0)
    const content: any[] = []
    if (plan.text) content.push({ type: 'text', text: plan.text })
    if (plan.toolUse) content.push({ type: 'tool_use', ...plan.toolUse })

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        id: `msg_mock_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: plan.stopReason ?? 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: Math.ceil((plan.text?.length ?? 10) / 4) }
      })
    )
    return
  }

  // ── OpenAI-compatible Chat Completions API (local-llm backend) ────
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    let openAiBodyStr: string
    try {
      openAiBodyStr = await readBody(req)
    } catch {
      // Client disconnected (ECONNRESET) — nothing to respond to.
      if (!res.headersSent) res.destroy()
      return
    }
    if (aborted) {
      if (!res.headersSent) res.destroy()
      return
    }

    let openAiBody: any
    try {
      openAiBody = JSON.parse(openAiBodyStr)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'invalid json' }))
      return
    }

    const model = openAiBody.model ?? 'default'
    const messages = Array.isArray(openAiBody.messages) ? openAiBody.messages : []
    const lastUserText = extractOpenAiLastUserText(messages)
    const hasTools = Array.isArray(openAiBody.tools) && openAiBody.tools.length > 0

    // Log the request
    requestLog.push({
      timestamp: Date.now(),
      model,
      messages,
      tools: openAiBody.tools,
      system: extractOpenAiSystemText(messages),
      format: 'openai'
    })

    if (VERBOSE) {
      console.log(`[mock-llm] ${req.method} ${url.pathname} model=${model} user="${lastUserText.slice(0, 80)}"`)
    }

    const plan = planResponse(lastUserText, messages, model, hasTools)
    // Size the prompt like a real server (~4 chars/token). The local-llm
    // backend trusts this count over its own estimate when deciding to
    // compact; a constant here means compaction never triggers.
    const promptTokens = Math.ceil(JSON.stringify({ messages, tools: openAiBody.tools ?? [] }).length / 4)
    const completionTokens = Math.ceil((plan.text?.length ?? 10) / 4)
    const pace: Pace | undefined = voiceTiming
      ? {
          promptMs: (promptTokens / voiceTiming.promptTokensPerSec) * 1000,
          tokenMs: 1000 / voiceTiming.decodeTokensPerSec
        }
      : undefined
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens
    }

    // Streaming response
    if (openAiBody.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      })

      // Hold the stream open if the script requests a delay. Bail early
      // if the client disconnects (restart mid-stream).
      if (plan.delayMs && plan.delayMs > 0) {
        let aborted = false
        req.on('close', () => {
          aborted = true
        })
        await new Promise<void>((resolve) => setTimeout(resolve, plan.delayMs))
        if (aborted || res.destroyed) {
          res.end()
          return
        }
      }

      // Like llama.cpp, send usage only when the client asks for it.
      await streamOpenAiResponse(res, plan, model, openAiBody.stream_options?.include_usage ? usage : undefined, pace)
      res.end()
      return
    }

    // Non-streaming response
    if (pace) await sleep(pace.promptMs + completionTokens * pace.tokenMs)
    if (aborted) return
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: plan.text ?? null
    }
    if (plan.toolUse) {
      message.tool_calls = [
        {
          id: plan.toolUse.id,
          type: 'function',
          function: { name: plan.toolUse.name, arguments: JSON.stringify(plan.toolUse.input) }
        }
      ]
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        id: `chatcmpl-mock-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message,
            finish_reason: plan.toolUse ? 'tool_calls' : 'stop'
          }
        ],
        usage
      })
    )
    return
  }

  // ── Models endpoint (SDK + OpenAI-compatible clients probe this) ──
  // A local OpenAI-compatible endpoint with one model (the route picker UI script).
  if (url.pathname === '/lab/v1/models' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'qwen3.8-27b' }] }))
    return
  }

  if (url.pathname === '/v1/models' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        data: [
          { id: 'claude-sonnet-4-20250514', display_name: 'Claude Sonnet 4', created_at: '2025-05-14' },
          { id: 'claude-opus-4-20250514', display_name: 'Claude Opus 4', created_at: '2025-05-14' },
          { id: 'default', display_name: 'Mock Local Model', created_at: '2025-01-01' }
        ]
      })
    )
    return
  }

  // Image generation stub (OpenAI images API shape, as stable-diffusion.cpp's sd-server serves it): the
  // `image_generate` tool posts here. The prompt picks the behaviour: `[wait=ms]` answers late, `[fail]` is
  // an HTTP 500 with an error text. GET /mock/images lists what arrived; DELETE clears it.
  if (url.pathname === '/mock/images' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(imageRequests))
    return
  }
  if (url.pathname === '/mock/images' && req.method === 'DELETE') {
    imageRequests.length = 0
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"ok":true}')
    return
  }
  if ((url.pathname === '/v1/images/generations' || url.pathname === '/v1/images/edits') && req.method === 'POST') {
    const bodyStr = await readBody(req)
    const wait = /\[wait=(\d+)\]/.exec(bodyStr)
    imageRequests.push({
      route: url.pathname,
      contentType: String(req.headers['content-type'] ?? ''),
      authorization: String(req.headers.authorization ?? ''),
      body: bodyStr.slice(0, 4000)
    })
    if (wait) await new Promise((r) => setTimeout(r, Number(wait[1])))
    if (bodyStr.includes('[fail]')) {
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'stub image server: out of memory' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        created: Math.floor(Date.now() / 1000),
        data: [{ b64_json: STUB_PNG_B64 }],
        output_format: 'png'
      })
    )
    return
  }

  // Catch-all — always log unhandled routes so we can discover what the
  // claude CLI probes on startup.
  console.log(`[mock-llm] unhandled: ${req.method} ${url.pathname}`)
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'not found', path: url.pathname }))
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[mock-llm] listening on :${PORT} (HTTP)`)
})

// ── HTTPS listener for Claude CLI phone-home ────────────────────────
// The claude binary connects to api.anthropic.com:443 for auth/model
// discovery before making Messages API calls. By running an HTTPS
// server on port 443, the container's extra_hosts DNS override can
// route api.anthropic.com here instead of the real API. This lets the
// binary's startup handshake succeed with mock responses.
const CERT_DIR = '/tmp/mock-certs'
try {
  if (!fs.existsSync(`${CERT_DIR}/key.pem`)) {
    fs.mkdirSync(CERT_DIR, { recursive: true })
    execSync(
      `openssl req -x509 -newkey rsa:2048 -keyout ${CERT_DIR}/key.pem ` +
        `-out ${CERT_DIR}/cert.pem -days 365 -nodes -subj '/CN=api.anthropic.com' 2>/dev/null`
    )
  }
  const tlsServer = https.createServer(
    { key: fs.readFileSync(`${CERT_DIR}/key.pem`), cert: fs.readFileSync(`${CERT_DIR}/cert.pem`) },
    server.listeners('request')[0] as http.RequestListener // reuse the same handler
  )
  tlsServer.listen(TLS_PORT, '0.0.0.0', () => {
    console.log(`[mock-llm] listening on :${TLS_PORT} (HTTPS — Claude CLI phone-home)`)
  })
  tlsServer.on('error', (err) => {
    console.warn(`[mock-llm] HTTPS listener failed (non-fatal): ${err.message}`)
  })
} catch (err: any) {
  console.warn(`[mock-llm] HTTPS setup skipped (openssl unavailable?): ${err.message}`)
}

process.on('unhandledRejection', (err) => {
  console.warn('[mock-llm] unhandled rejection (swallowed):', (err as Error)?.message ?? err)
})
process.on('SIGTERM', () => {
  server.close()
  process.exit(0)
})
process.on('SIGINT', () => {
  server.close()
  process.exit(0)
})
