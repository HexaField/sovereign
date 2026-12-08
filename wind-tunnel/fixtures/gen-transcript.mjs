// Deterministic Claude Code transcript generator for the s54/s55 scenarios.
//
// Runs inside the Sovereign container (piped to `node --input-type=module -`),
// so large transcripts never get committed or copied over the Docker boundary.
//
// Env: SWT_OUT (file to write), SWT_BYTES (target size), SWT_SEED,
// SWT_BIG_EVERY (one 0.2–1.2 MB tool result per this many tool calls).
//
// The shape follows real transcripts: user prompts, assistant lines with
// thinking / text / tool_use blocks and a `usage` block, tool_result user
// lines, compact_boundary system entries with their summary, and the
// non-message lines the CLI interleaves.

import { closeSync, openSync, writeSync } from 'node:fs'

const out = process.env.SWT_OUT
const targetBytes = Number(process.env.SWT_BYTES)
const bigEvery = Number(process.env.SWT_BIG_EVERY)
let seed = Number(process.env.SWT_SEED)
if (!out || !targetBytes || !bigEvery || !seed) throw new Error('SWT_OUT, SWT_BYTES, SWT_BIG_EVERY, SWT_SEED required')

// mulberry32
function rand() {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const between = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1))

const WORDS =
  'the server reads every line of a transcript before it returns a page “quoted” naïve café → ✓ const value = await load(path)\n\t{ "key": [1, 2, 3] }'.split(
    ' '
  )
let corpus = ''
while (corpus.length < 1_400_000) corpus += WORDS[between(0, WORDS.length - 1)] + ' '
function text(chars) {
  const start = between(0, corpus.length - chars - 1)
  return corpus.slice(start, start + chars)
}

let clock = Date.UTC(2026, 0, 1)
let counter = 0
let toolCalls = 0
let written = 0
let pending = []
let pendingBytes = 0
const fd = openSync(out, 'w')

function flush() {
  if (!pending.length) return
  writeSync(fd, pending.join(''))
  pending = []
  pendingBytes = 0
}

function emit(entry) {
  clock += between(500, 4000)
  const line =
    JSON.stringify({
      parentUuid: `u${counter}`,
      uuid: `u${++counter}`,
      sessionId: 'swt-seeded',
      ...entry,
      timestamp: new Date(clock).toISOString()
    }) + '\n'
  const bytes = Buffer.byteLength(line)
  written += bytes
  pending.push(line)
  pendingBytes += bytes
  if (pendingBytes > 4_000_000) flush()
}

const usage = () => ({
  input_tokens: between(1, 400),
  output_tokens: between(20, 2000),
  cache_read_input_tokens: between(20_000, 180_000),
  cache_creation_input_tokens: between(0, 6000)
})

function assistant(content, stopReason) {
  emit({
    type: 'assistant',
    message: {
      type: 'message',
      id: `msg_${counter}`,
      role: 'assistant',
      model: 'claude-sonnet',
      content,
      stop_reason: stopReason,
      usage: usage()
    }
  })
}

function toolCycle() {
  const id = `toolu_${counter}`
  const blocks = []
  if (rand() < 0.4) blocks.push({ type: 'thinking', thinking: text(between(100, 1500)), signature: 'sig' })
  if (rand() < 0.3) blocks.push({ type: 'text', text: text(between(60, 600)) })
  blocks.push({ type: 'tool_use', id, name: 'Bash', input: { command: text(between(40, 700)) } })
  assistant(blocks, 'tool_use')
  toolCalls++
  const big = toolCalls % bigEvery === 0
  const result = text(big ? between(200_000, 1_150_000) : between(200, 6000))
  emit({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result }] },
    toolUseResult: { interrupted: false, isImage: false }
  })
}

let round = 0
while (written < targetBytes) {
  round++
  emit({ type: 'user', message: { role: 'user', content: `request ${round}: ${text(between(40, 800))}` } })
  const cycles = between(3, 30)
  for (let i = 0; i < cycles; i++) toolCycle()
  assistant([{ type: 'text', text: `reply ${round}: ${text(between(200, 3000))}` }], 'end_turn')
  if (round % 7 === 0) emit({ type: 'file-history-snapshot', snapshot: { trackedFileBackups: {} } })
  if (round % 60 === 0) {
    emit({
      type: 'system',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      compactMetadata: { trigger: 'auto', preTokens: between(150_000, 190_000) }
    })
    emit({ type: 'user', isCompactSummary: true, message: { role: 'user', content: text(8000) } })
  }
}
flush()
closeSync(fd)
console.log(JSON.stringify({ bytes: written, lines: counter, rounds: round }))
