// The two tools of the `call` tool profile: a thread that is a live video call
// reads the presence thread and asks it. Presence (Claude, with every tool)
// does the lookup and answers with a normal message into the call thread.

import type { ToolSchema } from '../inference.js'
import type { ToolResult } from './index.js'

export const READ_PRESENCE = 'read_presence'
export const ASK_PRESENCE = 'ask_presence'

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
}

export const CALL_TOOL_SCHEMAS: ToolSchema[] = [
  {
    type: 'function',
    function: {
      name: READ_PRESENCE,
      description: 'Read the most recent messages of the presence thread (text only), oldest first.',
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
      name: ASK_PRESENCE,
      description:
        'Ask the presence thread a short question you cannot answer yourself. Its answer arrives later as a new message in this call. Send only the question, never the transcript.',
      parameters: {
        type: 'object',
        required: ['question'],
        properties: { question: { type: 'string', description: 'One short question.' } },
        additionalProperties: false
      }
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

export function createCallToolExecutor(deps: CallToolsDeps) {
  const fail = (error: string): ToolResult => ({ content: '', error })

  return async (toolName: string, input: Record<string, unknown>): Promise<ToolResult> => {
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
        return { content: 'Asked. The answer arrives later as a new message; tell the caller you will check.' }
      }
      return fail(`Unknown tool: ${toolName}`)
    } catch (err) {
      return fail(`${toolName} failed: ${(err as Error).message ?? String(err)}`)
    }
  }
}
