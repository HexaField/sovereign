// A thread with a tool profile (a call) on a backend whose tools come over MCP (claude-code):
// what that session may use. The local-llm backend applies the profile itself (`profileToolSet`).

import { ASK_PRESENCE, LEAVE_CALL, READ_PRESENCE, SAY } from './local-llm/tools/call.js'
import { CALL_TILE } from './call-tile.js'
import type { ToolProfile } from './local-llm/config.js'

/** `say` as the CLI names it. What a call session gives it is all that is heard. */
export const SAY_MCP_TOOL = `mcp__sovereign__${SAY}`

/** `ask_presence` as the CLI names it. A turn that sent a question says nothing more. */
export const ASK_PRESENCE_MCP_TOOL = `mcp__sovereign__${ASK_PRESENCE}`

/** The words of a `say` call's input, or '' when it has none. */
export function saidText(input: unknown): string {
  const text = (input as { text?: unknown } | null)?.text
  return typeof text === 'string' ? text.trim() : ''
}

/**
 * Everything such a session can do. A profile may list less, never more:
 * a call may only speak, ask the presence thread, edit its tile, and leave.
 */
const CALL_MCP_TOOLS = [SAY, ASK_PRESENCE, READ_PRESENCE, CALL_TILE, LEAVE_CALL]
/** These go to the participant, over the thread's tile URL. */
const NEEDS_TILE = [CALL_TILE, LEAVE_CALL]

export interface CallSession {
  /** The MCP tools of the session. Its plain text is never spoken: only `say` is. */
  tools: string[]
  /** The whole system prompt: `profilePrompts['<profile>:text']`. */
  prompt: string
}

interface Threads {
  get(id: string): { toolProfile?: string; tile?: string; archived?: boolean } | undefined
}

const threadId = (sessionKey: string): string => sessionKey.replace(/^agent:main:thread:/, '')

/** The tile edit API of a live thread. An ended call's tile is gone. */
export function tileOfThread(threads: Threads | undefined, id: string): string | undefined {
  const thread = threads?.get(threadId(id))
  return thread && !thread.archived ? thread.tile : undefined
}

/** The restrictions of a session, or undefined when its thread has no tool profile. */
export function callSessionOf(
  sessionKey: string,
  deps: {
    threads: Threads | undefined
    toolProfiles(): Record<string, string[] | ToolProfile> | undefined
    profilePrompts(): Record<string, string> | undefined
  }
): CallSession | undefined {
  const thread = deps.threads?.get(threadId(sessionKey))
  if (!thread?.toolProfile) return undefined
  const entry = deps.toolProfiles()?.[thread.toolProfile]
  const listed = (Array.isArray(entry) ? entry : entry?.tools) ?? []
  return {
    tools: CALL_MCP_TOOLS.filter((t) => listed.includes(t) && (!NEEDS_TILE.includes(t) || !!thread.tile)),
    prompt: deps.profilePrompts()?.[`${thread.toolProfile}:text`] ?? ''
  }
}
