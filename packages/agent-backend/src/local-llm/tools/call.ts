// The tools of the `call` tool profile: a thread that is a live video call
// speaks or stays silent, edits its tile, leaves, and reads and asks the presence
// thread. Presence (Claude, with every tool) does the lookup and answers with a
// normal message into the call thread.

import type { ToolSchema } from '../inference.js'
import type { ToolResult } from './index.js'
import { CALL_TILE, TILE_ACTIONS, callTile, leaveCall } from '../../call-tile.js'

export const READ_PRESENCE = 'read_presence'
export const ASK_PRESENCE = 'ask_presence'
export const SAY = 'say'
export const STAY_SILENT = 'stay_silent'
export const LEAVE_CALL = 'leave_call'

const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50
const MAX_TURN_CHARS = 2000
const MAX_QUESTION_CHARS = 2000

export interface CallToolsDeps {
  /** The presence thread's id (the gateway thread, as presence resolves it), or null when none exists. */
  presenceThreadId(): string | null
  /** Recent turns of a thread, oldest first. */
  history(threadId: string, limit: number): Promise<Array<{ role: string; content: string }>>
  /** Deliver a user message into a thread; starts a turn there. */
  send(threadId: string, text: string): Promise<void>
  /** The calling thread's id. */
  currentThreadId(): string | undefined
  /** The tile edit API of a thread (its `tile`), or undefined when it has no tile. */
  tileOf(threadId: string): string | undefined
}

// The descriptions say what each tool is for: an 8B model picked read_presence for
// "what's open on PR 603?" when they only said what each tool does. `say` is the reply tool
// of the call profile: the tool loop turns its `text` into the turn's assistant message.
export const CALL_TOOL_SCHEMAS: ToolSchema[] = [
  {
    type: 'function',
    function: {
      name: SAY,
      description: 'Speak a short reply in the call.',
      parameters: {
        type: 'object',
        required: ['text'],
        properties: { text: { type: 'string', description: 'What to say: one or two short spoken sentences.' } },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: ASK_PRESENCE,
      description:
        "Look up a fact not said in this call: pull requests, CI, releases, tasks, plans, code, dates, people's work. The answer arrives later.",
      parameters: {
        type: 'object',
        required: ['question'],
        properties: { question: { type: 'string', description: 'One short question.' } },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: CALL_TILE,
      description: 'Show, draw, list or change something on your video tile (your screen).',
      parameters: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', enum: [...TILE_ACTIONS] },
          id: { type: 'string', description: 'The element to patch, such as "card".' },
          html: { type: 'string', description: 'HTML for set (the whole screen) or patch (that element).' }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: READ_PRESENCE,
      description:
        'Read what the presence thread said recently. Only for "what have you been doing"; never for looking facts up.',
      parameters: {
        type: 'object',
        properties: {
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_LIMIT,
            description: `Messages to return (default ${DEFAULT_LIMIT}).`
          }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: STAY_SILENT,
      description:
        'Say nothing. For a line that is not meant for you, or that needs no answer. Call it alone, with no text.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
  },
  {
    type: 'function',
    function: {
      name: LEAVE_CALL,
      description: 'Leave the video call. Only when someone in the call asks you to leave.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }
    }
  }
]

/** The text delivered into the presence thread: who asked, the question, how to answer. */
export function formatPresenceQuestion(callThreadId: string, question: string): string {
  return [
    `[Call thread ${callThreadId} asks] ${question}`,
    '',
    `This comes from a live video call; Hex speaks your answer aloud. Reply with sessions_send to ${callThreadId}: one or two short spoken sentences.`
  ].join('\n')
}

/** `replyTool`: the tool that speaks, on a backend that has one; unset where the plain reply is spoken. */
export function createCallToolExecutor(deps: CallToolsDeps, replyTool?: string) {
  const fail = (error: string): ToolResult => ({ content: '', error })

  return async (toolName: string, input: Record<string, unknown>): Promise<ToolResult> => {
    // The tool loop speaks `say` itself; it reaches here only with no text to speak.
    if (toolName === SAY) return fail('say needs a text to speak')
    // The tool loop and the Claude hooks end the turn on this one.
    if (toolName === STAY_SILENT) return { content: 'You say nothing.' }
    if (toolName === CALL_TILE || toolName === LEAVE_CALL) {
      const callId = deps.currentThreadId()
      const tile = callId ? deps.tileOf(callId) : undefined
      if (!tile) return fail('this thread has no video tile')
      if (toolName === CALL_TILE) return callTile(tile, input)
      const left = await leaveCall(tile)
      if (left.error) return left
      const goodbye = replyTool ? `call ${replyTool} with a short goodbye` : 'say a short goodbye'
      return { content: `${left.content} Now ${goodbye}.` }
    }
    const presenceId = deps.presenceThreadId()
    if (!presenceId) return fail('no presence thread exists')
    try {
      if (toolName === READ_PRESENCE) {
        const raw =
          typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.floor(input.limit) : DEFAULT_LIMIT
        const limit = Math.min(MAX_LIMIT, Math.max(1, raw))
        const turns = await deps.history(presenceId, limit)
        const lines = turns
          .filter(
            (t) => (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string' && t.content.trim()
          )
          .slice(-limit)
          .map((t) => `${t.role}: ${t.content.trim().slice(0, MAX_TURN_CHARS)}`)
        return { content: lines.length > 0 ? lines.join('\n\n') : '(the presence thread has no messages)' }
      }
      if (toolName === ASK_PRESENCE) {
        const question = typeof input.question === 'string' ? input.question.trim() : ''
        if (!question) return fail('question is required')
        const callId = deps.currentThreadId()
        if (!callId) return fail('no calling thread')
        await deps.send(presenceId, formatPresenceQuestion(callId, question.slice(0, MAX_QUESTION_CHARS)))
        const reply = replyTool ? `call ${replyTool} with a short reply` : 'reply with a short sentence'
        return {
          content: `Asked. The answer arrives later as a new message. Now ${reply}, such as that you will check.`
        }
      }
      return fail(`Unknown tool: ${toolName}`)
    } catch (err) {
      return fail(`${toolName} failed: ${(err as Error).message ?? String(err)}`)
    }
  }
}
