// A thread with a tool profile (a call) on a backend whose tools come over MCP (claude-code):
// what that session may use. The local-llm backend applies the profile itself (`profileToolSet`).

import { ASK_PRESENCE, LEAVE_CALL, READ_PRESENCE, STAY_SILENT } from './local-llm/tools/call.js'
import { CALL_TILE } from './call-tile.js'
import type { ToolProfile } from './local-llm/config.js'

/**
 * Everything such a session can do besides speaking. A profile may list less, never more:
 * a call may only speak or stay silent, ask the presence thread, edit its tile, and leave.
 */
const CALL_MCP_TOOLS = [ASK_PRESENCE, READ_PRESENCE, CALL_TILE, STAY_SILENT, LEAVE_CALL]
/** These go to the participant, over the thread's tile URL. */
const NEEDS_TILE = [CALL_TILE, LEAVE_CALL]

export interface CallSession {
  /** The MCP tools of the session. No `say`: the reply text is what gets spoken. */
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
