// Tool-calling loop — sends messages to the inference server, executes tool
// calls, feeds results back, repeats until the model stops calling tools.
// Emits Sovereign AgentBackendEvents throughout so the UI sees live
// tool_call/tool_result/thinking activity while the loop runs.

import { randomUUID } from 'node:crypto'
import type { AgentBackendEvents, WorkItem } from '@sovereign/core'
import {
  ContextOverflowError,
  type ChatMessage as WireChatMessage,
  type CompletionResponse,
  type ToolChoice,
  type ToolSchema
} from './inference.js'
import type { ToolResult } from './tools/index.js'
import { ANNOUNCEMENT_NUDGE, announcesNextStep } from './announcement.js'
import { headAndTail } from './tools/spill.js'
import { repairNote, repairToolCall } from './tool-repair.js'

/**
 * A chat message as stored in a local-llm session: the OpenAI wire shape
 * plus local-only fields (`timestamp`, `reasoning`) used to reconstruct
 * ParsedTurn history from the persisted transcript.
 *
 * Strip `timestamp` and `reasoning` before sending over the wire via
 * `toWireMessages` in local-llm.ts.
 */
export interface ChatMessage extends WireChatMessage {
  timestamp: number
  /** Reasoning/thinking content produced alongside this assistant message.
   *  Local-only — never sent on the wire. Stored so the caller can populate
   *  ParsedTurn.thinkingBlocks from history and emit chat.work thinking events. */
  reasoning?: string
  /** A `<system-reminder>` block the harness put in this user message (context that changed
   *  since the system prompt was frozen). Sent before `content`; never shown as the user's text. */
  reminder?: string
}

export interface ToolLoopDeps {
  /** Sends a chat completion request, returns the full response. */
  complete: (
    messages: ChatMessage[],
    opts?: { tools?: ToolSchema[]; toolChoice?: ToolChoice; signal?: AbortSignal }
  ) => Promise<CompletionResponse>
  /** Executes a tool by name. */
  executeTool: (name: string, input: Record<string, unknown>) => Promise<ToolResult>
  /** Emit a Sovereign backend event. */
  emit: <K extends keyof AgentBackendEvents>(event: K, data: AgentBackendEvents[K]) => void
  /** Tool schemas to send with each request. When `getActiveSchemas` is set,
   *  this serves as the initial/fallback set only. */
  toolSchemas: ToolSchema[]
  /** Maximum loop iterations (prevent infinite tool loops). */
  maxIterations?: number
  /** Sent as the completions' `tool_choice` (default `auto`). */
  toolChoice?: ToolChoice
  /** A tool whose `text` argument is the turn's reply: that text becomes the assistant message
   *  and ends the turn. With it set nothing else speaks: a completion's plain text is dropped,
   *  so a turn without this call ends silent. The loop also never runs a
   *  tool twice in a turn, and hitting `maxIterations` ends the turn quietly (no summary
   *  completion, no error) since the caller wants a spoken reply or silence, not a recap. */
  replyTool?: string
  /** With `replyTool`: once one of these tools has succeeded in a turn, the turn says nothing. A
   *  reply-tool call in the same completion or a later one is dropped, not spoken and not kept.
   *  For a tool whose answer arrives later as a new message. */
  silentAfter?: readonly string[]
  /** Progressive tool disclosure — returns the currently active schema set
   *  (core + any schemas loaded via ToolSearch). When set, the tool loop
   *  calls this on each iteration instead of using the static `toolSchemas`. */
  getActiveSchemas?: () => ToolSchema[]
  /** Called between iterations with the server-reported prompt token count
   *  and the loop's messages array. The caller can modify messages in place
   *  (e.g. compact older messages into a summary) to stay within context. */
  onIterationEnd?: (promptTokens: number, messages: ChatMessage[]) => Promise<void>
  /** Called when the server rejects a request due to context overflow.
   *  The callback must compact messages in place to reduce context size.
   *  Returns true when compaction succeeded and the loop should retry. */
  onContextOverflow?: (messages: ChatMessage[]) => Promise<boolean>
  /** Called when a completion produces reasoning/thinking content.
   *  Receives the full reasoning block for the current iteration.
   *  The tool loop also emits a chat.work thinking event automatically —
   *  this callback is for callers that want to accumulate blocks separately
   *  (e.g. to populate ParsedTurn.thinkingBlocks on the final turn). */
  onThinking?: (content: string) => void
  /** After a tool round, a reply with no tool call whose last sentence announces a next step
   *  ("Committing:") gets one user-role note (`ANNOUNCEMENT_NUDGE`) and the loop goes on. At
   *  most once per turn; never with `replyTool`. */
  nudgeAnnouncedSteps?: boolean
  /** The turn's time limit. Past half and past 80% of it, the next tool result says so (once each). */
  timeBudget?: { startedAt: number; totalMs: number }
  /** Saves a tool result that is over the model cap and returns the file path. Throws when it
   *  cannot save. Without it, the model gets the head and the tail with no path. */
  spillResult?: (text: string, toolName: string) => string
}

export interface ToolLoopResult {
  /** The full message array — `messages`, mutated in place and returned for convenience. */
  messages: ChatMessage[]
  /** The last non-empty assistant text seen — the turn's final answer. */
  finalContent: string
  /** Tool calls executed across the whole loop. Lets the caller decide
   *  whether an otherwise textless final turn is still worth surfacing. */
  toolCallCount: number
  /** Last server-reported prompt token count — the most accurate measure
   *  of actual context usage. Used by the caller for compaction decisions. */
  lastPromptTokens?: number
  /** True when the loop ran out of rounds (`maxIterations`) rather than ending on an answer. */
  stoppedAtCap: boolean
}

const DEFAULT_MAX_ITERATIONS = 50

/** Failures of one identical call (tool and raw arguments) before its result says so. */
const REPEAT_FAILURE_LIMIT = 3
const REPEAT_FAILURE_NOTE = 'This exact call failed 3 times. Change the arguments or the approach.'

/** Sent once in a turn when a reply had reasoning and no answer, or ran out of tokens. */
export const FINAL_ANSWER_REQUEST =
  '(Sovereign) Your last reply had no final answer: it was reasoning only, or it was cut off at the ' +
  'token limit. Write a short final answer now.'

/** Sent when the loop ran out of rounds, for one last completion without tools. */
export const CAP_SYNTHESIS_REQUEST =
  'You have reached the maximum number of tool calls for this turn. ' +
  'Write a concise summary of what you accomplished and any remaining work. ' +
  'Do not call any more tools.'

function timeNote(fraction: 0.5 | 0.8, totalMs: number): string {
  const minutes = Math.round(totalMs / 60_000)
  return fraction === 0.5
    ? `[Time: over half of this turn's ${minutes} min is used. Plan to finish.]`
    : `[Time: 80% of this turn's ${minutes} min is used. Finish now and give your answer.]`
}

// Local models typically run with small context windows (32k tokens by
// default) — an unbounded tool result (e.g. Bash `cat` on a large file) fed
// straight back into the transcript can blow the window in a single round
// trip. Cap what goes back to the model; the live `chat.work` event carries
// the output up to its own (larger) cap for the UI.
const MAX_TOOL_RESULT_CHARS_FOR_MODEL = 48_000
const MAX_TOOL_RESULT_CHARS_FOR_UI = 4_000

function truncateForModel(text: string, toolName: string, deps: ToolLoopDeps): string {
  if (text.length <= MAX_TOOL_RESULT_CHARS_FOR_MODEL) return text
  let savedPath: string | undefined
  let saveError: string | undefined
  if (deps.spillResult) {
    try {
      savedPath = deps.spillResult(text, toolName)
    } catch (err) {
      saveError = (err as Error).message
    }
  }
  return headAndTail(text, MAX_TOOL_RESULT_CHARS_FOR_MODEL, savedPath, saveError)
}

/** Parse a tool call's `function.arguments` (JSON string, or occasionally
 *  an already-parsed object from more lenient servers) into a plain object. */
function parseToolArguments(rawArgs: unknown): { input: Record<string, unknown>; error?: string } {
  if (rawArgs == null) return { input: {} }
  if (typeof rawArgs === 'object') return { input: rawArgs as Record<string, unknown> }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) return { input: {} }
    try {
      let parsed: unknown = JSON.parse(trimmed)
      // Some models send the arguments object JSON-encoded twice.
      if (typeof parsed === 'string' && /^\s*\{/.test(parsed)) {
        try {
          parsed = JSON.parse(parsed)
        } catch {
          /* a plain string: no object reading */
        }
      }
      return { input: (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown> }
    } catch (err) {
      return {
        input: {},
        error: `Failed to parse tool arguments as JSON: ${(err as Error).message}. Raw arguments: ${trimmed.slice(0, 300)}`
      }
    }
  }
  return { input: {} }
}

/** Parse `<tool_call>...</tool_call>` XML tags from model text output.
 *  Many local models (Qwen3, Llama 3.x, Hermes) emit tool calls as
 *  structured text rather than populating the OpenAI `tool_calls` array.
 *  This fallback extracts those calls so the loop works regardless of
 *  whether the model server does server-side parsing. */
function parseToolCallsFromText(
  text: string
): Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> | undefined {
  const TAG_RE = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g
  const calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = []
  let match: RegExpExecArray | null
  while ((match = TAG_RE.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1])
      if (parsed && typeof parsed.name === 'string') {
        const args = parsed.arguments ?? parsed.parameters ?? {}
        calls.push({
          id: randomUUID(),
          type: 'function',
          function: {
            name: parsed.name,
            arguments: typeof args === 'string' ? args : JSON.stringify(args)
          }
        })
      }
    } catch {
      /* malformed JSON inside tag — skip */
    }
  }
  return calls.length > 0 ? calls : undefined
}

/** Extract `<think>...</think>` blocks from model content text, returning
 *  the thinking text and the content with those blocks removed.
 *
 *  Some servers (particularly llama.cpp with --reasoning off but thinking
 *  jinja template active) embed thinking directly in the content stream
 *  rather than emitting separate reasoning-delta events. This extracts
 *  those blocks before they get stripped by stripModelMetaTags, so the
 *  thinking content reaches the chat.work event. */
function extractEmbeddedThinking(text: string): { thinking: string; content: string } {
  let thinking = ''
  let content = text
  const THINK_RE = /<think>([\s\S]*?)<\/think>/g
  let match: RegExpExecArray | null
  const parts: string[] = []
  let lastIndex = 0
  while ((match = THINK_RE.exec(text)) !== null) {
    parts.push(text.slice(lastIndex, match.index))
    thinking += (thinking ? '\n' : '') + match[1].trim()
    lastIndex = match.index + match[0].length
  }
  if (thinking) {
    parts.push(text.slice(lastIndex))
    content = parts.join('').trim()
  }
  return { thinking, content }
}

/** Strip `<think>...</think>` blocks and `<tool_call>` tags from text,
 *  returning only the user-facing content. Models that do chain-of-thought
 *  (Qwen3 etc.) wrap reasoning in `<think>` tags — remove those so the
 *  final answer shown to the user stays clean. */
function stripModelMetaTags(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>\s*/g, '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>\s*/g, '')
    .trim()
}

/** Text to speak on a reply-tool profile: the plain-content cleanup, plus two leaks seen from
 *  qwen3-8b under a required tool choice: a stray `</think>` and a `say:` prefix. */
function spokenText(raw: string): string | undefined {
  const text = stripModelMetaTags(raw)
    .replace(/<\/?think>/g, '')
    .replace(/^\s*say\s*:\s*/i, '')
    .trim()
  return text || undefined
}

/** The non-empty `text` argument of a reply-tool call, or undefined when it has none. */
function replyTextOf(rawArgs: unknown): string | undefined {
  const raw = parseToolArguments(rawArgs).input.text
  return typeof raw === 'string' ? spokenText(raw) : undefined
}

/**
 * The transcript as a model with a reply tool is shown it: each earlier reply as the call that said
 * it. History keeps a reply as plain assistant text, and a model that reads that answers in plain
 * text, which nobody hears (qwen4-35b-a3b did for most follow-ups).
 */
function asReplyCalls(messages: ChatMessage[], replyTool: string): ChatMessage[] {
  return messages.flatMap((m, i): ChatMessage[] => {
    if (m.role !== 'assistant' || m.tool_calls || typeof m.content !== 'string' || !m.content) return [m]
    const id = `${replyTool}_${i}`
    const call = { name: replyTool, arguments: JSON.stringify({ text: m.content }) }
    return [
      { ...m, content: null, tool_calls: [{ id, type: 'function', function: call }] },
      { role: 'tool', content: 'Said.', tool_call_id: id, name: replyTool, timestamp: m.timestamp }
    ]
  })
}

/** What counts as the same call again: the tool, and its `action` where it has one (`call_tile` get then patch). */
function callKey(name: string, input: Record<string, unknown>): string {
  return typeof input.action === 'string' ? `${name}:${input.action}` : name
}

export async function runToolLoop(
  sessionKey: string,
  messages: ChatMessage[],
  deps: ToolLoopDeps,
  signal?: AbortSignal
): Promise<ToolLoopResult> {
  const maxIter = deps.maxIterations ?? DEFAULT_MAX_ITERATIONS
  let iterations = 0
  let finalContent = ''
  let toolCallCount = 0
  let lastPromptTokens: number | undefined
  const executedTools = new Set<string>()
  let silent = false
  let stoppedAtCap = false
  // Failures per identical call, and the time notes given.
  const failures = new Map<string, number>()
  let timeNotesGiven = 0
  let askedForAnswer = false
  let nudged = false

  for (;;) {
    if (iterations >= maxIter) {
      stoppedAtCap = true
      break
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    iterations++

    // Progressive tool disclosure: use dynamically expanded schemas when
    // available, falling back to the static set.
    const activeTools = deps.getActiveSchemas ? deps.getActiveSchemas() : deps.toolSchemas
    let response: CompletionResponse
    try {
      const sent = deps.replyTool ? asReplyCalls(messages, deps.replyTool) : messages
      response = await deps.complete(sent, { tools: activeTools, toolChoice: deps.toolChoice, signal })
    } catch (err) {
      if (err instanceof ContextOverflowError && deps.onContextOverflow) {
        deps.emit('chat.error', {
          sessionKey,
          error: `Context overflow detected — triggering emergency compaction`
        })
        const compacted = await deps.onContextOverflow(messages)
        if (compacted) {
          // Retry this iteration after compaction shrank the transcript
          iterations--
          continue
        }
      }
      throw err
    }
    const choice = response.choices?.[0]
    if (!choice) break

    // Track server-reported prompt tokens for accurate compaction decisions
    if (response.usage?.prompt_tokens) {
      lastPromptTokens = response.usage.prompt_tokens
    }

    // ── Thinking / reasoning content ────────────────────────────────
    // Combine API-level reasoning (from reasoning-delta events) with any
    // <think> blocks embedded in the content stream (for servers that
    // don't separate them). Emit a thinking work item so the UI renders
    // it alongside tool calls.

    const rawContent = choice.message?.content ?? null

    // Extract <think> blocks from content BEFORE stripping (so we capture them)
    const { thinking: embeddedThinking, content: contentWithoutThink } = rawContent
      ? extractEmbeddedThinking(rawContent)
      : { thinking: '', content: '' }

    // Merge API reasoning + embedded thinking into one block
    const fullReasoning = [response.reasoning, embeddedThinking].filter(Boolean).join('\n').trim()

    if (fullReasoning) {
      // Notify caller so it can accumulate thinking blocks per-turn
      deps.onThinking?.(fullReasoning)

      deps.emit('chat.work', {
        sessionKey,
        work: {
          type: 'thinking',
          output: fullReasoning.slice(0, MAX_TOOL_RESULT_CHARS_FOR_UI),
          timestamp: Date.now()
        } as WorkItem
      })
    }

    // Determine tool calls: prefer the structured `tool_calls` array from
    // the server, but fall back to parsing `<tool_call>` tags from the
    // text content when the server doesn't do its own extraction.
    let resolvedToolCalls = choice.message?.tool_calls?.map((tc) => ({
      ...tc,
      id: tc.id || randomUUID()
    }))

    // Use content-without-think for tool call parsing (think blocks already removed)
    const rawContentForTools = contentWithoutThink || rawContent
    if ((!resolvedToolCalls || resolvedToolCalls.length === 0) && rawContentForTools) {
      resolvedToolCalls = parseToolCallsFromText(rawContentForTools)
    }

    // Strip remaining meta tags (tool_call tags) from user-facing content
    const cleanContent = contentWithoutThink ? stripModelMetaTags(contentWithoutThink) : null

    // The reply tool: its text is the turn's assistant message. Other calls in the same
    // completion still run first, so history stays valid (tool_calls always get results).
    const replyCall = deps.replyTool
      ? resolvedToolCalls?.find(
          (tc) => tc.function?.name === deps.replyTool && replyTextOf(tc.function?.arguments) !== undefined
        )
      : undefined
    const replyText = replyCall ? replyTextOf(replyCall.function?.arguments) : undefined
    // The calls that get run and kept in history: not the reply, which becomes a message.
    const callsToRun = replyCall
      ? resolvedToolCalls?.filter((tc) => tc.function?.name !== deps.replyTool)
      : resolvedToolCalls

    // On a reply-tool profile only the reply tool speaks. Any plain text is dropped, from
    // speech and from history: it was never said.
    const content = !deps.replyTool ? cleanContent : callsToRun?.length || silent ? null : (replyText ?? null)
    const assistantMsg: ChatMessage = {
      role: 'assistant',
      content,
      tool_calls: replyCall ? (callsToRun?.length ? callsToRun : undefined) : resolvedToolCalls,
      // Store reasoning for history reconstruction (populates thinkingBlocks)
      reasoning: fullReasoning || undefined,
      timestamp: Date.now()
    }
    // A silent turn on a reply-tool profile leaves no assistant message.
    if (!deps.replyTool || content || assistantMsg.tool_calls) messages.push(assistantMsg)

    if (assistantMsg.content) {
      finalContent = assistantMsg.content
      deps.emit('chat.stream', { sessionKey, text: assistantMsg.content })
    }

    const toolCalls = assistantMsg.tool_calls
    // Lenient by design: several llama.cpp / ollama / vLLM builds don't set
    // finish_reason: 'tool_calls' correctly even when tool_calls IS present.
    // Trust the presence of tool_calls over finish_reason for cross-server
    // compatibility rather than gating on finish_reason.
    if (!toolCalls || toolCalls.length === 0) {
      // Reasoning is not an answer, and a reply cut off at the token limit is not one either:
      // ask once for a short one. A reply-tool profile never speaks plain text, so it is not asked.
      const noAnswer = (!cleanContent && !!fullReasoning) || choice.finish_reason === 'length'
      if (noAnswer && !deps.replyTool && !askedForAnswer && !signal?.aborted) {
        askedForAnswer = true
        messages.push({ role: 'user', content: FINAL_ANSWER_REQUEST, timestamp: Date.now() })
        continue
      }
      if (
        deps.nudgeAnnouncedSteps &&
        !deps.replyTool &&
        !nudged &&
        toolCallCount > 0 &&
        assistantMsg.content &&
        announcesNextStep(assistantMsg.content)
      ) {
        nudged = true
        messages.push({ role: 'user', content: ANNOUNCEMENT_NUDGE, timestamp: Date.now() })
        continue
      }
      break
    }

    // The time note due, if any, goes on this round's last tool result.
    let dueTimeNote: string | undefined
    if (deps.timeBudget && deps.timeBudget.totalMs > 0) {
      const used = (Date.now() - deps.timeBudget.startedAt) / deps.timeBudget.totalMs
      const mark = used >= 0.8 ? 2 : used >= 0.5 ? 1 : 0
      if (mark > timeNotesGiven) {
        dueTimeNote = timeNote(mark === 2 ? 0.8 : 0.5, deps.timeBudget.totalMs)
        timeNotesGiven = mark
      }
    }

    let stopAfterThisRound = false
    for (const toolCall of toolCalls) {
      toolCallCount++
      const toolCallId = toolCall.id // already normalized to a non-empty id above
      const { input: rawInput, error: parseError } = parseToolArguments(toolCall.function?.arguments)
      // Fix the name and the arguments where the schema allows one reading only.
      const repaired = parseError ? undefined : repairToolCall(toolCall.function?.name ?? '', rawInput, activeTools)
      const fnName = repaired?.name ?? toolCall.function?.name ?? ''
      const input = repaired?.input ?? rawInput

      deps.emit('chat.work', {
        sessionKey,
        work: {
          type: 'tool_call',
          toolCallId,
          name: fnName,
          input: parseError ? String(toolCall.function?.arguments ?? '') : JSON.stringify(input),
          timestamp: Date.now()
        } as WorkItem
      })

      let result: ToolResult
      if (parseError) {
        result = { content: '', error: parseError }
      } else if (repaired && repaired.errors.length > 0) {
        result = {
          content: '',
          error: `Invalid arguments for ${fnName}: ${repaired.errors.join('; ')}. Fix the arguments and call ${fnName} again.`
        }
      } else if (deps.replyTool && executedTools.has(callKey(fnName, input))) {
        // A second ask in one turn is a loop, not progress: refuse it and end the turn.
        result = { content: '', error: `${fnName} was already called this turn` }
        stopAfterThisRound = true
      } else {
        executedTools.add(callKey(fnName, input))
        result = await deps.executeTool(fnName, input)
        if (!result.error && deps.silentAfter?.includes(fnName)) silent = true
      }
      const resultText = result.error
        ? `Error: ${result.error}${result.content ? `\n${result.content}` : ''}`
        : result.content
      let outputText =
        repaired && repaired.notes.length > 0 ? `${repairNote(repaired.notes)}\n${resultText}` : resultText
      if (result.error) {
        const key = `${fnName}\u0000${String(toolCall.function?.arguments ?? '')}`
        const count = (failures.get(key) ?? 0) + 1
        failures.set(key, count)
        if (count >= REPEAT_FAILURE_LIMIT) outputText += `\n\n${REPEAT_FAILURE_NOTE}`
      }
      if (dueTimeNote && toolCall === toolCalls[toolCalls.length - 1]) outputText += `\n\n${dueTimeNote}`

      deps.emit('chat.work', {
        sessionKey,
        work: {
          type: 'tool_result',
          toolCallId,
          name: fnName,
          output: outputText.slice(0, MAX_TOOL_RESULT_CHARS_FOR_UI),
          timestamp: Date.now()
        } as WorkItem
      })

      messages.push({
        role: 'tool',
        name: fnName,
        content: truncateForModel(outputText, fnName, deps),
        tool_call_id: toolCallId,
        timestamp: Date.now()
      })
    }

    if (replyText !== undefined) {
      if (!silent) {
        messages.push({ role: 'assistant', content: replyText, timestamp: Date.now() })
        finalContent = replyText
        deps.emit('chat.stream', { sessionKey, text: replyText })
      }
      break
    }
    if (stopAfterThisRound) break

    // Between iterations: let the caller compact if context grew too large.
    // This prevents single-turn tool loops from blowing past the context
    // window without triggering compaction (which otherwise only fires
    // between sendMessage calls).
    if (deps.onIterationEnd && lastPromptTokens) {
      await deps.onIterationEnd(lastPromptTokens, messages)
    }
  }

  if (stoppedAtCap && !deps.replyTool) {
    // Force a synthesis turn — one final no-tools completion so the user
    // always gets an answer instead of silence when the loop hits its cap.
    // Best-effort: if the synthesis fails, the error still fires below.
    try {
      // A user-role note: a system message would join the leading system block and rewrite the prefix.
      messages.push({ role: 'user', content: CAP_SYNTHESIS_REQUEST, timestamp: Date.now() })
      if (!signal?.aborted) {
        const synthesis = await deps.complete(messages, { signal })
        const synText = synthesis.choices?.[0]?.message?.content
        if (synText) {
          const clean = stripModelMetaTags(synText)
          if (clean) {
            finalContent = clean
            deps.emit('chat.stream', { sessionKey, text: clean })
            messages.push({
              role: 'assistant',
              content: clean,
              reasoning: synthesis.reasoning,
              timestamp: Date.now()
            })
          }
        }
      }
    } catch {
      /* synthesis failed — fall through to error event */
    }

    deps.emit('chat.error', {
      sessionKey,
      error: `Tool loop reached the maximum of ${maxIter} iterations without a final answer.`
    })
  }

  return { messages, finalContent, toolCallCount, lastPromptTokens, stoppedAtCap }
}
