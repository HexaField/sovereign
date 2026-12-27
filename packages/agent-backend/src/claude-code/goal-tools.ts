// Goal tools: an agent reads the goal feed. One tool, `goal_list`, and it is read-only.
//
// An agent may not set an intention, pin a goal, set target concepts or give a drift verdict: those are a person's.
// So no tool here takes such an argument, and none writes. Sovereign has no signal that tells a person's request from an
// agent's, so no write tool exists until it does. Bound late by the server to the goal job; absent when `goals.enabled`
// is false.

import { tool } from '@anthropic-ai/claude-agent-sdk'
import type { GoalStatus } from '@sovereign/core'
import { z } from 'zod'

export const GOAL_TOOLS = ['goal_list'] as const

export interface GoalListInput {
  /** Undefined: the server takes the calling thread's membrane. */
  membrane?: string
  /** The calling thread; its membrane is the default. */
  calledBy: string
}

/** The part of a goal card the tool reads. `GoalCard` of `@sovereign/work-graph` fits. */
export interface GoalCardLike {
  id: string
  title: string
  status: GoalStatus
  /** The newest assessment, if any. Its one-line state is the card's state line. */
  assessment?: { stateLine: string }
  progressDone: number
  progressTotal: number
  progressBlocked: number
  intention?: { text: string }
  behind: boolean
}

/** Late-bound by the server once the goal job exists. */
export interface GoalMcpDeps {
  list?(input: GoalListInput): Promise<GoalCardLike[]>
}

export const GOAL_LIST_DESCRIPTION =
  "List a membrane's goals: each one's title, status, one-line state, progress numbers, intention text and `behind` " +
  '(true when the assessment is out of date or missing, so a refresh is due). Read-only. `membrane` defaults to this ' +
  "thread's membrane. You cannot change a goal or its intention: those are the user's."

const okJson = (obj: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj, null, 2) }] })

/** goal_list, once the server has bound it; none for a session without a calling thread. */
export function goalTools(deps: GoalMcpDeps | undefined, threadId: string | undefined): any[] {
  if (!deps?.list || !threadId) return []
  const { list } = deps
  return [
    tool(
      'goal_list',
      GOAL_LIST_DESCRIPTION,
      { membrane: z.string().optional().describe("The membrane id. Default: this thread's membrane.") },
      async (args) => {
        const cards = await list({
          ...(args.membrane?.trim() ? { membrane: args.membrane.trim() } : {}),
          calledBy: threadId
        })
        return okJson(
          cards.map((c) => ({
            id: c.id,
            title: c.title,
            status: c.status,
            ...(c.assessment?.stateLine ? { stateLine: c.assessment.stateLine } : {}),
            progressDone: c.progressDone,
            progressTotal: c.progressTotal,
            progressBlocked: c.progressBlocked,
            ...(c.intention ? { intention: c.intention.text } : {}),
            behind: c.behind
          }))
        )
      },
      { annotations: { readOnlyHint: true } }
    )
  ]
}
