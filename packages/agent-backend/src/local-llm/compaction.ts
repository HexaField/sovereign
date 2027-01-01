// Compaction planning for the local-llm backend: the session's budget, which
// messages a compaction drops, and the transcript the summary model reads.
// Pure functions — local-llm.ts runs the summary call and applies the plan.
//
// Rules (see packages/agent-backend/AGENTS.md, Context management (local-llm)):
// - The budget comes from the session's endpoint: its contextWindow and
//   compactThreshold overrides, then the global values, then window × 0.75.
// - A compaction drops the oldest messages until the estimate sits at the
//   target (half the window), so the context must grow by a quarter of the
//   window before the next one. A plan that frees less than 5 % of the window
//   does not run.
// - The latest real user message is never dropped: it stays verbatim, right
//   after the summary, and the kept messages after it start on a round
//   boundary so every tool result keeps its tool call.

import { ANNOUNCEMENT_NUDGE } from './announcement.js'
import { CAP_SYNTHESIS_REQUEST, FINAL_ANSWER_REQUEST, type ChatMessage } from './tool-loop.js'

export const COMPACT_THRESHOLD_RATIO = 0.75
/** After a compaction the context should sit at or below this share of the window. */
export const COMPACT_TARGET_RATIO = 0.5
/** A compaction that frees less than this share of the window does not run. */
export const COMPACT_MIN_RECLAIM_RATIO = 0.05
/** Tokens the new summary is assumed to take when planning (at most a quarter of what it replaces). */
export const COMPACT_SUMMARY_ALLOWANCE_TOKENS = 2048
/** Max chars of dropped content fed into the summarisation prompt. */
export const COMPACT_SUMMARY_INPUT_CHARS = 40_000
/** Share of COMPACT_SUMMARY_INPUT_CHARS given to the oldest messages; the rest goes to the newest. */
const SUMMARY_HEAD_SHARE = 0.25
/** Per-message cap in the summary transcript, so one tool result cannot fill it. */
const SUMMARY_MAX_CHARS_PER_MESSAGE = 2000

export interface CompactionBudget {
  contextWindow: number
  /** Compact when the prompt reaches this many tokens. */
  compactThreshold: number
  /** A compaction drops messages until the estimate is at or below this. */
  target: number
  /** A plan that frees fewer tokens than this does not run. */
  minReclaim: number
}

/** The budget for a context window and an optional configured threshold. A threshold at or
 *  over the window is ignored (window × 0.75 instead). */
export function compactionBudget(contextWindow: number, compactThreshold?: number): CompactionBudget {
  const threshold =
    compactThreshold && compactThreshold > 0 && compactThreshold < contextWindow
      ? compactThreshold
      : Math.floor(contextWindow * COMPACT_THRESHOLD_RATIO)
  return {
    contextWindow,
    compactThreshold: threshold,
    target: Math.floor(Math.min(contextWindow * COMPACT_TARGET_RATIO, (threshold * 2) / 3)),
    minReclaim: Math.floor(contextWindow * COMPACT_MIN_RECLAIM_RATIO)
  }
}

/** True for a compaction summary (model-written, legacy, or heuristic fallback). */
export function isCompactionSummary(content: string | null | undefined): boolean {
  if (!content) return false
  return (
    content.startsWith('[CONTEXT COMPACTION') ||
    content.startsWith('[Compacted') ||
    content.startsWith('[Earlier conversation compacted')
  )
}

/** The user-role notes the harness writes in the loop. */
const HARNESS_NOTES = new Set([ANNOUNCEMENT_NUDGE, FINAL_ANSWER_REQUEST, CAP_SYNTHESIS_REQUEST])

/** True for a user-role message the harness wrote (a loop note or a compaction summary), not the user. */
export function isHarnessNote(m: ChatMessage): boolean {
  return m.role === 'user' && (HARNESS_NOTES.has(m.content ?? '') || isCompactionSummary(m.content))
}

/** Index of the latest user message the user wrote, or -1. */
export function latestUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !isHarnessNote(messages[i])) return i
  }
  return -1
}

function messageChars(m: ChatMessage): number {
  const content = typeof m.content === 'string' ? m.content.length : 0
  const calls = m.tool_calls ? JSON.stringify(m.tool_calls).length : 0
  return content + calls + (m.reminder?.length ?? 0)
}

export interface CompactionPlan {
  /** Messages the summary replaces, oldest first (a leading prior summary removed). */
  dropped: ChatMessage[]
  /** The transcript after the summary: the kept user message (if it was in the span), then the tail. */
  kept: ChatMessage[]
  /** A prior compaction summary found at the start of the dropped span. */
  priorSummary: string
  /** The latest user message, kept verbatim — shown to the summary model as the active request. */
  activeRequest?: ChatMessage
  /** Estimated prompt tokens before and after. */
  preTokens: number
  postTokens: number
}

export interface PlanOptions {
  /** Prompt tokens now (server-reported when known). */
  promptTokens: number
  budget: CompactionBudget
  /** Chars sent besides `messages` (system prompt, tool schemas) — calibrates chars to tokens. */
  fixedChars: number
  /** Plan even under the threshold (context overflow). */
  force?: boolean
}

/**
 * Which messages a compaction drops, or null when it should not run: under the threshold, nothing
 * safe to drop, or the plan frees less than `budget.minReclaim`.
 *
 * Split points are round boundaries (a message that is not a tool result), so a tool result never
 * loses its call; before the active request only where a user turn starts. The tail always keeps the last round. The latest real user message is never in
 * the dropped set: when the split passes it, it moves to the front of the kept part.
 */
export function planCompaction(messages: ChatMessage[], opts: PlanOptions): CompactionPlan | null {
  const { promptTokens, budget } = opts
  if (!opts.force && promptTokens < budget.compactThreshold) return null

  const msgChars = messages.map(messageChars)
  const totalChars = opts.fixedChars + msgChars.reduce((a, b) => a + b, 0)
  // chars/4 underestimates JSON and code; scale it so the parts add up to the real prompt.
  const rawEstimate = Math.ceil(totalChars / 4)
  const scale = rawEstimate > 0 ? Math.min(3, Math.max(0.5, promptTokens / rawEstimate)) : 1
  const tokensOf = (chars: number) => Math.ceil((chars / 4) * scale)

  const userIdx = latestUserIndex(messages)
  // The last round stays: split no later than the last message that is not a tool result.
  let maxSplit = messages.length - 1
  while (maxSplit > 0 && messages[maxSplit].role === 'tool') maxSplit--
  if (maxSplit <= 0) return null

  let droppedChars = 0
  let chosen = -1
  let postTokens = promptTokens
  for (let split = 1; split <= maxSplit; split++) {
    const i = split - 1
    if (i !== userIdx) droppedChars += msgChars[i]
    const next = messages[split].role
    if (next === 'tool') continue // not a round boundary
    // Before the active request, cut only where a user turn starts, so the kept part opens on a
    // user message (templates that need roles to alternate). After it the request leads anyway.
    if (split <= userIdx && next === 'assistant') continue
    const dropCount = userIdx >= 0 && userIdx < split ? split - 1 : split
    if (dropCount === 0) continue
    chosen = split
    const droppedTokens = tokensOf(droppedChars)
    const summaryTokens = Math.min(COMPACT_SUMMARY_ALLOWANCE_TOKENS, Math.ceil(droppedTokens / 4))
    postTokens = promptTokens - droppedTokens + summaryTokens
    if (postTokens <= budget.target) break
  }
  if (chosen < 0) return null
  if (promptTokens - postTokens < budget.minReclaim) return null

  const span = messages.slice(0, chosen)
  const activeRequest = userIdx >= 0 && userIdx < chosen ? messages[userIdx] : undefined
  const dropped = span.filter((m) => m !== activeRequest)
  let priorSummary = ''
  // A summary is a user-role message (a `system` one in sessions saved before that).
  if (dropped.length > 0 && isCompactionSummary(dropped[0].content)) {
    priorSummary = dropped[0].content ?? ''
    dropped.shift()
  }
  const kept = [...(activeRequest ? [activeRequest] : []), ...messages.slice(chosen)]
  return {
    dropped,
    kept,
    priorSummary,
    activeRequest: activeRequest ?? (userIdx >= 0 ? messages[userIdx] : undefined),
    preTokens: promptTokens,
    postTokens: Math.max(0, postTokens)
  }
}

function transcriptLine(msg: ChatMessage): string {
  const role = msg.role === 'tool' ? `tool(${msg.name ?? '?'})` : msg.role
  const calls = msg.tool_calls?.length
    ? ` [calls: ${msg.tool_calls.map((c) => `${c.function?.name ?? '?'}(${(c.function?.arguments ?? '').slice(0, 200)})`).join(', ')}]`
    : ''
  const content = typeof msg.content === 'string' ? msg.content : ''
  const truncated =
    content.length > SUMMARY_MAX_CHARS_PER_MESSAGE
      ? content.slice(0, SUMMARY_MAX_CHARS_PER_MESSAGE) + ' [truncated]'
      : content
  return `[${role}]:${calls} ${truncated}`
}

/**
 * The dropped span as text for the summary model, at most `limit` chars. When it is longer, the
 * oldest quarter and the newest three quarters stay and the middle is marked omitted: the newest
 * messages hold the current task, the oldest its origin.
 */
export function buildCompactionTranscript(dropped: ChatMessage[], limit = COMPACT_SUMMARY_INPUT_CHARS): string {
  const lines = dropped.map(transcriptLine)
  const sep = 2 // '\n\n'
  const total = lines.reduce((n, l) => n + l.length + sep, 0)
  if (total <= limit) return lines.join('\n\n')

  const headBudget = Math.floor(limit * SUMMARY_HEAD_SHARE)
  const head: string[] = []
  let used = 0
  for (const line of lines) {
    if (used + line.length + sep > headBudget) break
    head.push(line)
    used += line.length + sep
  }
  const tail: string[] = []
  let tailUsed = 0
  const tailBudget = limit - used
  for (let i = lines.length - 1; i >= head.length; i--) {
    const line = lines[i]
    if (tailUsed + line.length + sep > tailBudget) break
    tail.unshift(line)
    tailUsed += line.length + sep
  }
  const omitted = lines.length - head.length - tail.length
  return [...head, `[...${omitted} messages omitted for brevity...]`, ...tail].join('\n\n')
}
