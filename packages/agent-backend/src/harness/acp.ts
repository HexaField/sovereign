// The client side of the Agent Client Protocol (https://agentclientprotocol.com),
// for a harness CLI that runs as an ACP server over stdio (`devin acp`):
// JSON-RPC 2.0, one message per line. The runner sends `initialize`,
// `session/new` (cwd, the run's MCP servers) and one `session/prompt` (the
// brief); the agent streams `session/update` notifications until the prompt
// returns its `stopReason`. Permission requests are allowed: the CLI's own
// config (deny rules) and sandbox decide what runs.
//
// The updates become the run's transcript as it happens (createAcpTranscript):
// turns for the subagent view, and live chat.stream / chat.work events shaped
// as a Claude Code subagent's.

import type { ParsedTurn, WorkItem } from '@sovereign/core'
import type { McpServerSpec } from './mcp.js'

export const ACP_PROTOCOL_VERSION = 1

type NameValue = { name: string; value: string }
export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: NameValue[] }
  | { type: 'http'; name: string; url: string; headers: NameValue[] }

const pairs = (o: Record<string, string> = {}): NameValue[] =>
  Object.entries(o).map(([name, value]) => ({ name, value }))

/** The neutral MCP set as `session/new` takes it. */
export function acpMcpServers(mcp: Record<string, McpServerSpec>): AcpMcpServer[] {
  return Object.entries(mcp).map(([name, s]) =>
    s.type === 'stdio'
      ? { name, command: s.command, args: s.args, env: pairs(s.env) }
      : { type: 'http', name, url: s.url, headers: pairs(s.headers) }
  )
}

/** What the runner emits for one update: streamed text, or a work item. */
export type AcpLive = { text: string } | { work: WorkItem }

export interface AcpTranscript {
  /** The turns so far: one per agent step (its thoughts, message, then tool calls). */
  readonly turns: ParsedTurn[]
  /** Apply one `session/update`; returns what to emit live. */
  apply(update: any, at: number): AcpLive[]
  /** The final agent message: the report. */
  report(): string
  /** The messages since the last tool call, as the closing chat.turn shows them. */
  tail(): string
}

function text(block: any): string {
  if (typeof block?.text === 'string') return block.text
  if (typeof block?.resource?.text === 'string') return block.resource.text
  return ''
}

/** A tool call's content (text, resources, diffs) as text. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const c of content) {
    if (c?.type === 'content') parts.push(text(c.content))
    else if (c?.type === 'diff' && typeof c.path === 'string') {
      const lines = (s: unknown, mark: string) => (typeof s === 'string' && s ? s.split('\n').map((l) => mark + l) : [])
      parts.push([c.path, ...lines(c.oldText, '-'), ...lines(c.newText, '+')].join('\n'))
    }
  }
  return parts.filter(Boolean).join('\n')
}

function json(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value ?? {})
}

const PLAN_MARK: Record<string, string> = { completed: 'x', in_progress: '~' }

export function createAcpTranscript(): AcpTranscript {
  const turns: ParsedTurn[] = []
  let cur: ParsedTurn | undefined
  let last: 'message' | 'thought' | 'tool' | undefined
  /** Messages since the last tool call; streamed text, not yet narration. */
  let pending: string[] = []
  const calls = new Map<string, { call: WorkItem; output: string; done: boolean }>()
  let plans = 0

  const open = (at: number): ParsedTurn => {
    cur = { role: 'assistant', content: '', timestamp: at, workItems: [], thinkingBlocks: [] }
    turns.push(cur)
    return cur
  }

  /** Text streamed before a tool call is narration: it moves into the work list, as Claude's does. */
  const narrate = (at: number): AcpLive[] => {
    const narration = pending.join('\n\n').trim()
    pending = []
    return narration ? [{ work: { type: 'thinking', output: narration, timestamp: at } }] : []
  }

  const startCall = (id: string, u: any, at: number): AcpLive[] => {
    const turn = cur ?? open(at)
    const name = String(u._meta?.['cognition.ai/inferenceToolName'] ?? u.title ?? u.kind ?? 'tool')
    const call: WorkItem = {
      type: 'tool_call',
      name,
      input: json(u.rawInput ?? (u.title ? { title: u.title } : {})),
      toolCallId: id,
      timestamp: at
    }
    turn.workItems.push(call)
    calls.set(id, { call, output: '', done: false })
    last = 'tool'
    return [...narrate(at), { work: call }]
  }

  const updateCall = (id: string, u: any, at: number): AcpLive[] => {
    const entry = calls.get(id)!
    if (u.rawInput !== undefined) entry.call.input = json(u.rawInput)
    const out = contentText(u.content) || (u.rawOutput !== undefined ? json(u.rawOutput) : '')
    if (out) entry.output = out
    if (entry.done || (u.status !== 'completed' && u.status !== 'failed')) return []
    entry.done = true
    const output = u.status === 'failed' ? `Error: ${entry.output || 'tool call failed'}` : entry.output
    const result: WorkItem = { type: 'tool_result', output, toolCallId: id, timestamp: at }
    const turn = turns.find((t) => t.workItems.includes(entry.call)) ?? cur!
    turn.workItems.push(result)
    return [{ work: result }]
  }

  return {
    turns,

    apply(u, at) {
      switch (u?.sessionUpdate) {
        case 'agent_message_chunk': {
          const t = text(u.content)
          if (!t) return []
          // A message after tool calls or a thought is the next one.
          const fresh = last !== 'message'
          if (!cur || (fresh && (cur.content || cur.workItems.length))) open(at)
          cur!.content += t
          const sep = fresh && pending.length ? '\n\n' : ''
          if (fresh) pending.push(t)
          else pending[pending.length - 1] += t
          last = 'message'
          return [{ text: sep + t }]
        }
        case 'agent_thought_chunk': {
          const t = text(u.content)
          if (!t) return []
          if (last === 'thought' && cur) {
            cur.thinkingBlocks[cur.thinkingBlocks.length - 1] += t
          } else {
            if (!cur || cur.content || cur.workItems.length) open(at)
            cur!.thinkingBlocks.push(t)
          }
          last = 'thought'
          return [
            { work: { type: 'thinking', output: cur!.thinkingBlocks[cur!.thinkingBlocks.length - 1], timestamp: at } }
          ]
        }
        case 'tool_call':
        case 'tool_call_update': {
          const id = String(u.toolCallId ?? '')
          const live = calls.has(id) ? [] : startCall(id, u, at)
          return [...live, ...updateCall(id, u, at)]
        }
        case 'plan': {
          if (!Array.isArray(u.entries)) return []
          const id = `plan-${++plans}`
          const live = startCall(
            id,
            { _meta: { 'cognition.ai/inferenceToolName': 'plan' }, rawInput: { entries: u.entries } },
            at
          )
          const list = u.entries.map((e: any) => `- [${PLAN_MARK[e?.status] ?? ' '}] ${e?.content ?? ''}`).join('\n')
          return [
            ...live,
            ...updateCall(
              id,
              { status: 'completed', content: [{ type: 'content', content: { type: 'text', text: list } }] },
              at
            )
          ]
        }
        default:
          return []
      }
    },

    report() {
      for (let i = turns.length - 1; i >= 0; i--) if (turns[i].content.trim()) return turns[i].content.trim()
      return ''
    },

    tail() {
      return pending
        .map((p) => p.trim())
        .filter(Boolean)
        .join('\n\n')
    }
  }
}

export interface AcpEnd {
  stopReason?: string
  error?: string
}

// A retryable `session/prompt` error (the provider's windowed rate limit ends
// every run on the account in the same second): wait out the reset the message
// states, then prompt the same session to continue. Any other error, and a
// retryable error past these bounds, still ends the run.
const RETRYABLE_FLAG = 'cognition.ai/retryable'
const RATE_LIMIT_RE = /rate limit/i
const RESET_IN_RE = /reset in (\d+) seconds/i
/** Past the stated reset; 60 s is the whole wait when none is stated. */
const RETRY_GRACE_S = 5
const RETRY_FALLBACK_S = 60
const RETRY_MAX_S = 15 * 60
/** Give up after this many waits in a row, or this much total waiting. */
const RETRY_MAX_WAITS = 10
const RETRY_MAX_TOTAL_S = 60 * 60
const CONTINUE_PROMPT = 'Continue the task from where you stopped.'

const retryableError = (error: any): boolean =>
  error?.data?.[RETRYABLE_FLAG] === true || RATE_LIMIT_RE.test(String(error?.message ?? ''))
const retryWaitSeconds = (message: string): number => {
  const reset = RESET_IN_RE.exec(message)
  return Math.min(reset ? Number(reset[1]) + RETRY_GRACE_S : RETRY_FALLBACK_S, RETRY_MAX_S)
}

export interface AcpSession {
  /** Feed one line of the agent's stdout. */
  line(line: string): void
  /** `session/cancel`: the prompt then ends with stopReason `cancelled`. A cancel during a rate-limit wait ends at once. */
  cancel(): void
}

/**
 * Drive one prompt over an ACP connection: initialize, session/new,
 * session/prompt with the brief, then `onEnd` once with the prompt's
 * stopReason (or the error of whichever request failed).
 */
export function startAcpSession(opts: {
  write: (line: string) => void
  cwd: string
  prompt: string
  mcpServers: AcpMcpServer[]
  onUpdate: (update: any) => void
  onEnd: (end: AcpEnd) => void
  /** A retryable prompt error is being waited out: how long, which wait, and the provider's message. */
  onWait?: (info: { seconds: number; attempt: number; message: string }) => void
}): AcpSession {
  let nextId = 0
  let sessionId: string | undefined
  let ended = false
  let waits = 0
  let waitedSeconds = 0
  let waitTimer: ReturnType<typeof setTimeout> | undefined
  const waiting = new Map<number, { method: string; done: (result: any) => void }>()
  const send = (m: object) => opts.write(JSON.stringify({ jsonrpc: '2.0', ...m }))
  const request = (method: string, params: object, done: (result: any) => void) => {
    const id = ++nextId
    waiting.set(id, { method, done })
    send({ id, method, params })
  }
  const end = (e: AcpEnd) => {
    if (ended) return
    ended = true
    if (waitTimer) {
      clearTimeout(waitTimer)
      waitTimer = undefined
    }
    opts.onEnd(e)
  }

  const sendPrompt = (text: string) =>
    request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, (p) =>
      end({ stopReason: String(p?.stopReason ?? 'end_turn') })
    )

  request(
    'initialize',
    {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'sovereign', version: '1' }
    },
    () =>
      request('session/new', { cwd: opts.cwd, mcpServers: opts.mcpServers }, (r) => {
        sessionId = String(r?.sessionId ?? '')
        sendPrompt(opts.prompt)
      })
  )

  return {
    line(line) {
      if (!line.trim().startsWith('{')) return
      let m: any
      try {
        m = JSON.parse(line)
      } catch {
        return
      }
      if (typeof m?.method === 'string' && m.id !== undefined) {
        // A request from the agent. Only permission is a capability we offered.
        if (m.method === 'session/request_permission') {
          const options: any[] = Array.isArray(m.params?.options) ? m.params.options : []
          const allow =
            options.find((o) => o?.kind === 'allow_once') ?? options.find((o) => String(o?.kind).startsWith('allow'))
          send({
            id: m.id,
            result: { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } }
          })
        } else {
          send({ id: m.id, error: { code: -32601, message: `${m.method} is not supported` } })
        }
      } else if (m?.method === 'session/update') {
        opts.onUpdate(m.params?.update)
      } else if (m?.id !== undefined && waiting.has(m.id)) {
        const { method, done } = waiting.get(m.id)!
        waiting.delete(m.id)
        if (!m.error) {
          done(m.result)
          return
        }
        const message = String(m.error.message ?? JSON.stringify(m.error))
        if (method === 'session/prompt' && retryableError(m.error)) {
          const seconds = retryWaitSeconds(message)
          if (waits < RETRY_MAX_WAITS && waitedSeconds + seconds <= RETRY_MAX_TOTAL_S) {
            waits += 1
            waitedSeconds += seconds
            opts.onWait?.({ seconds, attempt: waits, message })
            waitTimer = setTimeout(() => {
              waitTimer = undefined
              sendPrompt(CONTINUE_PROMPT)
            }, seconds * 1000)
            waitTimer.unref?.()
            return
          }
        }
        end({ error: message })
      }
    },

    cancel() {
      if (waitTimer) {
        clearTimeout(waitTimer)
        waitTimer = undefined
        end({ stopReason: 'cancelled' })
        return
      }
      if (sessionId && !ended) send({ method: 'session/cancel', params: { sessionId } })
    }
  }
}
