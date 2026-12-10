// Claude Code session JSONL reader. The on-disk format is one JSON object per
// line, each with `type: 'user' | 'assistant' | 'system'` and a nested
// `message` object whose shape matches Anthropic's message format. We
// normalize each line into the shape `parseTurns` consumes, run it through
// the generic shared parser, then hand every turn to `classifyClaudeCodeTurn`
// — the single place Claude Code envelope grammars (cron, task-notification,
// invoke, compaction, error) are decoded.

import fs from 'node:fs'
import path from 'node:path'
import { foldSystemEventsIntoWork, type ParsedTurn } from '@sovereign/core'
import {
  parseTurns as parseTurnsGeneric,
  readLinesFromEnd,
  readMessagesFromEnd,
  readRecentMessages as sharedReadRecent,
  stripTimestamp
} from '@sovereign/primitives'
import { classifyClaudeCodeTurn } from './classify.js'
import { ASK_PRESENCE_MCP_TOOL, SAY_MCP_TOOL, saidText } from '../call-session.js'
import { PRESENCE_ASKED } from '../local-llm/tools/call.js'

/**
 * Normalize one JSONL entry from a Claude Code session file into the message
 * shape the shared parser expects. Returns null for entries that shouldn't
 * surface as turns (summary entries, custom-title entries, etc.).
 */
/** Detect SDK-injected slash-command synthetics that look like user turns
 *  but are actually internal Claude Code chatter the user never typed. */
function isSlashCommandSynthetic(text: string): boolean {
  const t = text.trimStart()
  return (
    t.startsWith('<local-command-caveat>') ||
    t.startsWith('<command-name>') ||
    t.startsWith('<command-message>') ||
    t.startsWith('<command-args>') ||
    t.startsWith('<local-command-stdout>') ||
    t.startsWith('<local-command-stderr>')
  )
}

export function normalizeClaudeCodeEntry(entry: any): any | null {
  if (!entry || typeof entry !== 'object') return null

  const tsRaw = entry.timestamp ?? entry.message?.timestamp
  const timestamp = typeof tsRaw === 'number' ? tsRaw : typeof tsRaw === 'string' ? Date.parse(tsRaw) || 0 : 0

  if (entry.type === 'user' && entry.message) {
    // SDK flags for entries that exist in the JSONL for resume-correctness but
    // MUST NOT render as user turns: the post-compaction rehydration message,
    // any entry tagged transcript-only-visible. Honour both.
    if (entry.isCompactSummary === true) return null
    if (entry.isVisibleInTranscriptOnly === true) return null
    // `isMeta` user entries are text the CLI injects for the model, never
    // typed by the user: a skill's full text after a `Skill` call, image size
    // notes after an image, local-command caveats, "no visible output" nudges.
    if (entry.isMeta === true) return null
    // Slash-command artefacts (`/compact`, future `/something` invocations)
    // arrive as user turns whose content is a `<command-name>…` envelope.
    // Pure Claude Code internal chatter — drop.
    const raw = entry.message.content
    if (typeof raw === 'string' && isSlashCommandSynthetic(raw)) return null
    return {
      role: 'user',
      content: raw,
      timestamp
    }
  }
  if (entry.type === 'assistant' && entry.message) {
    return {
      role: 'assistant',
      content: entry.message.content,
      timestamp,
      stopReason: entry.message.stop_reason
    }
  }
  // Hook lifecycle attachments — the CLI records shell-hook stdout as
  // `type: 'attachment'` entries with `attachment.type === 'hook_success'`
  // (or `hook_cancelled` / `hook_system_message` / `hook_additional_context`).
  // These are how cozempic guard messages, SessionStart plugin hooks, and any
  // other user-configured shell hook surface into the transcript. Fold them
  // through the shared classifier so the client can render them as system_event
  // rows inside the neighbouring tool-call list rather than dropping them.
  if (entry.type === 'attachment' && entry.attachment) {
    const att = entry.attachment
    const attType = att.type
    if (
      attType === 'hook_success' ||
      attType === 'hook_cancelled' ||
      attType === 'hook_system_message' ||
      attType === 'hook_additional_context'
    ) {
      const stdout = (att.stdout ?? att.content ?? '').toString().trim()
      const stderr = (att.stderr ?? '').toString().trim()
      // Nothing to render if the hook produced no output at all — skip so we
      // don't clutter the transcript with empty rows.
      if (!stdout && !stderr) return null
      const hookEvent = att.hookEvent ?? 'Hook'
      const hookName = (att.hookName ?? '').replace(/^.*:/, '').trim()
      const marker = hookName ? `🪝 ${hookEvent} · ${hookName}` : `🪝 ${hookEvent}`
      const body = stderr && !stdout ? `[stderr] ${stderr}` : stderr ? `${stdout}\n[stderr] ${stderr}` : stdout
      return {
        role: 'system',
        content: `${marker}\n${body}`,
        timestamp
      }
    }
    // Any other attachment type — keep the existing skip behaviour.
    return null
  }
  if (entry.type === 'system' && (entry.subtype === 'compact_boundary' || entry.subtype === 'compaction')) {
    // The SDK writes compaction metadata under `compactMetadata` (camelCase)
    // with `preTokens` / `postTokens`. Tolerate `compact_metadata` /
    // `pre_tokens` / `post_tokens` for forward-compat with older SDK builds.
    const meta = entry.compactMetadata ?? entry.compact_metadata ?? {}
    const pre =
      typeof meta.preTokens === 'number' ? meta.preTokens : typeof meta.pre_tokens === 'number' ? meta.pre_tokens : null
    const post =
      typeof meta.postTokens === 'number'
        ? meta.postTokens
        : typeof meta.post_tokens === 'number'
          ? meta.post_tokens
          : null
    const trigger = meta.trigger ?? 'auto'
    const parts: string[] = ['⚙️ Compacted']
    if (pre != null && post != null) {
      parts.push(`(${pre.toLocaleString()} → ${post.toLocaleString()} tokens, ${trigger})`)
    } else if (trigger) {
      parts.push(`(${trigger})`)
    }
    return {
      role: 'system',
      content: parts.join(' '),
      timestamp
    }
  }
  // summary / title / other system metadata — skip.
  return null
}

/**
 * A call session's turn, as the call heard it: the reply is what went to `say` before any question
 * to presence was sent, and its plain text, which nobody heard, is narration. A turn of narration
 * alone is no turn, as on the live path.
 */
export function asSaid(turn: ParsedTurn): ParsedTurn[] {
  if (turn.role !== 'assistant') return [turn]
  const results = new Map(turn.workItems.filter((w) => w.type === 'tool_result').map((w) => [w.toolCallId, w.output]))
  // No result yet counts as sent, as on the live path.
  const asked = turn.workItems.findIndex(
    (w) =>
      w.type === 'tool_call' &&
      w.name === ASK_PRESENCE_MCP_TOOL &&
      (results.get(w.toolCallId) ?? PRESENCE_ASKED) === PRESENCE_ASKED
  )
  const said = turn.workItems
    .slice(0, asked < 0 ? undefined : asked)
    .filter((w) => w.type === 'tool_call' && w.name === SAY_MCP_TOOL)
    .map((w) => saidText(JSON.parse(w.input ?? '{}')))
    .filter((text, i, all) => text && text !== all[i - 1])
  if (!said.length && turn.workItems.every((w) => w.type === 'thinking')) return []
  const unsaid = turn.content ? [{ type: 'thinking' as const, output: turn.content, timestamp: turn.timestamp }] : []
  return [{ ...turn, content: said.join('\n\n'), workItems: [...turn.workItems, ...unsaid] }]
}

/** Apply Claude Code-specific classification on top of the shared parser. `call`: a call session's transcript. */
export function parseClaudeCodeTurns(messages: any[], call = false): ParsedTurn[] {
  const turns = parseTurnsGeneric(messages, {
    shouldKeepTurn: (turn) => {
      const text = (turn.content ?? '').trim()
      if (!text) return true
      // Drop legacy bare cron chips with no body — they carry no signal once
      // the envelope is decoded by the classifier.
      if (text === '[Cron]' || text === 'Cron') return false
      return true
    }
  })
  const classified = turns.map(classifyClaudeCodeTurn)
  return foldSystemEventsIntoWork(call ? classified.flatMap(asSaid) : classified)
}

/** Read the tail of a Claude Code session JSONL file (recent N messages). */
export function readRecentClaudeCodeMessages(
  filePath: string,
  limit = 200
): Promise<{ messages: any[]; hasMore: boolean }> {
  return sharedReadRecent(filePath, limit, normalizeClaudeCodeEntry)
}

/** How many messages back a history read without a cursor looks. */
export const RECENT_MESSAGE_WINDOW = 2000

/** The shared parser drops a prompt that repeats within this long. */
export const DUPLICATE_PROMPT_MS = 10_000

/** A message that ends the round before it: a user message that is more than tool results. */
export function startsRound(msg: any): boolean {
  if (msg.role !== 'user') return false
  if (!Array.isArray(msg.content)) return true
  const blocks = msg.content as any[]
  return blocks.some((b) => b.type === 'text' && b.text) || !blocks.some((b) => b.type === 'tool_result')
}

/**
 * Whether the last `limit` turns parsed from a tail match a whole-file parse.
 * The turns before them must hold a reply (the anchor that system events from
 * older rounds would otherwise attach to) and span the duplicate-prompt window.
 */
function pageIsSettled(turns: ParsedTurn[], limit: number): boolean {
  const head = turns.length - limit
  return (
    head > 0 &&
    turns.slice(0, head).some((t) => t.role === 'assistant') &&
    turns[head].timestamp - turns[0].timestamp > DUPLICATE_PROMPT_MS
  )
}

/**
 * One page of a transcript's turns: the last `limit` turns, or the last `limit`
 * (default 50) older than `before`. Without a cursor it looks no further back
 * than `RECENT_MESSAGE_WINDOW` messages. Reads from the end of the file and
 * stops once the page is complete, parsing little more than the page itself.
 */
export async function readClaudeCodePage(
  filePath: string,
  opts: { before?: number; limit?: number },
  call = false
): Promise<{ turns: ParsedTurn[]; hasMore: boolean }> {
  const { before } = opts
  const limit = opts.limit ?? (before ? 50 : undefined)
  const window = before ? Infinity : RECENT_MESSAGE_WINDOW
  const parse = (newestFirst: any[]): ParsedTurn[] => {
    const turns = parseClaudeCodeTurns(newestFirst.slice().reverse(), call)
    return before ? turns.filter((t) => t.timestamp < before) : turns
  }

  const messages: any[] = [] // newest first
  let truncated = false
  let roundBegin = 0 // where in `messages` the round being read begins
  let rounds = 0
  let nextCheck = limit && limit > 0 ? Math.ceil(limit / 2) + 2 : Infinity
  for await (const msg of readMessagesFromEnd(filePath, normalizeClaudeCodeEntry)) {
    if (messages.length >= window) {
      truncated = true
      break
    }
    messages.push(msg)
    if (!startsRound(msg)) continue
    const begin = roundBegin
    roundBegin = messages.length
    if (before && msg.timestamp >= before) {
      // A round past the cursor that has a reply takes every event that newer
      // rounds would attach backwards, so those newer rounds can go.
      if (parseClaudeCodeTurns(messages.slice(begin).reverse()).some((t) => t.role === 'assistant')) {
        messages.splice(0, begin)
        roundBegin = messages.length
      }
      continue
    }
    if (++rounds < nextCheck) continue
    nextCheck = Math.ceil(rounds * 1.5)
    const turns = parse(messages)
    if (pageIsSettled(turns, limit!)) return { turns: turns.slice(-limit!), hasMore: true }
  }

  const turns = parse(messages)
  const cut = limit !== undefined && turns.length > limit
  return { turns: cut ? turns.slice(-limit) : turns, hasMore: cut || truncated }
}

/** Resolve the on-disk session file path for a (projectsDir, sessionId) pair. */
export function findSessionFile(projectsDir: string, sessionId: string): string | null {
  const candidate = path.join(projectsDir, `${sessionId}.jsonl`)
  return fs.existsSync(candidate) ? candidate : null
}

/** Usage of the API calls a session made at or after `sinceMs`, read from its
 *  JSONL. Claude Code writes one line per content block of an assistant
 *  message, each carrying the same usage, so calls count once per message id.
 *
 *  `added` counts the tokens these calls added to the context: the first
 *  call's output, then each later call's growth over the call before it
 *  (prompt + output, cached or not), never less than zero. The baseline is
 *  the first call at or after `sinceMs`, never a call before it: a recycle or
 *  a compaction rewrites the file, so the call before may be missing and the
 *  whole existing context would read as added. A cold cache that writes the
 *  context again adds nothing; a compaction that shrinks it adds nothing.
 *
 *  Reads from the end and stops at the first call before `sinceMs`. */
export async function usageSinceFromFile(
  filePath: string,
  sinceMs: number
): Promise<{
  inputTokens: number
  outputTokens: number
  cacheRead: number
  cacheWrite: number
  calls: number
  added: number
}> {
  const out = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, calls: 0, added: 0 }
  // Newest first.
  const calls = new Map<string, any>()
  let unnamed = 0
  try {
    for await (const line of readLinesFromEnd(filePath)) {
      if (!line.includes('"usage"')) continue
      try {
        const entry = JSON.parse(line)
        const usage = entry?.message?.usage
        const t = Date.parse(entry?.timestamp ?? '')
        if (!usage || !Number.isFinite(t)) continue
        const id = entry.message.id ?? entry.requestId ?? entry.uuid ?? `unnamed ${unnamed++}`
        if (t < sinceMs) break
        // Moves an id to its earliest line, whose usage and place count.
        calls.delete(id)
        calls.set(id, usage)
      } catch {
        /* malformed line */
      }
    }
  } catch {
    return out /* file missing */
  }
  let context = 0
  for (const usage of [...calls.values()].reverse()) {
    const input = usage.input_tokens ?? 0
    const output = usage.output_tokens ?? 0
    const cacheRead = usage.cache_read_input_tokens ?? 0
    const cacheWrite = usage.cache_creation_input_tokens ?? 0
    // The run's first call: its prompt was there before the run, only its output is new.
    const previous = out.calls === 0 ? input + cacheRead + cacheWrite : context
    context = input + cacheRead + cacheWrite + output
    out.inputTokens += input
    out.outputTokens += output
    out.cacheRead += cacheRead
    out.cacheWrite += cacheWrite
    out.added += Math.max(0, context - previous)
    out.calls++
  }
  return out
}

/** Return the LAST turn's usage from a session file — the actual snapshot of
 *  how many tokens currently fill the context window.  Each turn's
 *  `input_tokens` already covers the full conversation, so only the final
 *  entry matters for "current fill". Reads from the end and stops there. */
export async function latestUsageFromFile(filePath: string): Promise<{
  inputTokens: number
  outputTokens: number
  cacheRead: number
  cacheWrite: number
}> {
  try {
    for await (const line of readLinesFromEnd(filePath)) {
      if (!line.includes('"usage"')) continue
      try {
        const usage = JSON.parse(line)?.message?.usage
        if (usage) {
          return {
            inputTokens: usage.input_tokens ?? 0,
            outputTokens: usage.output_tokens ?? 0,
            cacheRead: usage.cache_read_input_tokens ?? 0,
            cacheWrite: usage.cache_creation_input_tokens ?? 0
          }
        }
      } catch {
        /* malformed line */
      }
    }
  } catch {
    /* file missing */
  }
  return { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 }
}

// Expose for tests/utilities; not used by parser internally.
export { stripTimestamp }
