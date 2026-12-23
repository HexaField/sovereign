// Action tools: an agent finds actions (action_list), leaves the user something
// to do (action_open), changes one (action_update, for instance after the user
// asked a question about it), or records that it is finished or dropped (action_done). The user sees them in
// the thread's Actions tab and in the Forge's Actions view. Closing sends no
// message. Bound late by the server to the work graph's action service.

import { tool } from '@anthropic-ai/claude-agent-sdk'
import {
  ACTION_STATUSES,
  DECISION_SOURCE_KINDS,
  type Action,
  type ActionStatus,
  type DecisionSource
} from '@sovereign/core'
import { z } from 'zod'

export const ACTION_TOOLS = ['action_list', 'action_open', 'action_update', 'action_done'] as const

export interface ActionListInput {
  /** Undefined: the server takes the calling thread's membrane. */
  membrane?: string
  /** 'all': every status */
  status: ActionStatus | 'all'
  /** The calling thread; its membrane is the default. */
  calledBy: string
}

export interface ActionOpenInput {
  what: string
  why: string
  how: string
  source?: DecisionSource
  group?: string
  /** The thread the action belongs to; questions about it go here. */
  threadId: string
  /** Undefined: the server takes the calling thread's membrane. */
  membrane?: string
  /** The calling thread; its membrane is the default. */
  createdBy: string
}

export interface ActionUpdateInput {
  id: string
  what?: string
  why?: string
  how?: string
  group?: string
}

/** Late-bound by the server once the forge service exists. */
export interface ActionMcpDeps {
  /** Newest first */
  list?(input: ActionListInput): Promise<Action[]>
  open?(input: ActionOpenInput): Promise<Action>
  update?(input: ActionUpdateInput): Promise<Action>
  done?(id: string, status: 'done' | 'dropped', note?: string): Promise<Action>
}

const okJson = (obj: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj, null, 2) }] })

export const ACTION_LIST_DESCRIPTION =
  "List the user's actions, newest first, with their ids, so you can change one (action_update) or close it (action_done). " +
  "`status` defaults to open ('all' for every status); `membrane` defaults to this thread's membrane. " +
  'Filter with `threadId` (the thread an action belongs to) and `group`.'

export const ACTION_OPEN_DESCRIPTION =
  'Leave the user something to do. The user sees it in the Actions tab of this thread and in the Forge Actions view, and can ask this thread questions about it. ' +
  'ALL THREE fields must be filled with concrete content: `what` is the task in one line; `why` says why it matters now (markdown, a few lines: what breaks or improves, the deadline, who is waiting); ' +
  '`how` says how to do it (markdown: steps, commands, links, files; enough that the user can start without asking). ' +
  'Empty, vague or placeholder text ("TBD", "see above") is wrong: look up what you need first. ' +
  'Use it for things only the user can do or should decide to do; use decision_open for a question with answers. ' +
  "`threadId` defaults to this thread; `membrane` defaults to this thread's membrane; put the same `group` on related actions. " +
  'Returns the action with its id.'

export const ACTION_UPDATE_DESCRIPTION =
  'Change an open action: any of `what`, `why`, `how` and `group`. Use it when the user asked a question about the action and your answer changes it, or when a voice note needs its why and how filled in. ' +
  'Send the full new text of every field you change, with concrete content. Sends no message.'

export const ACTION_DONE_DESCRIPTION =
  'Close an open action: `done` (default) when it got done, or `dropped` when it no longer applies. An optional `note` says how it ended. Sends no message to anyone.'

/** action_list / action_open / action_update / action_done, once the server has bound them; none for a session without a calling thread. */
export function actionTools(deps: ActionMcpDeps | undefined, threadId: string | undefined): any[] {
  if (!deps?.list || !deps.open || !deps.update || !deps.done || !threadId) return []
  const { list, open, update, done } = deps
  const body = (what: string) => z.string().trim().min(1).describe(what)
  return [
    tool(
      'action_list',
      ACTION_LIST_DESCRIPTION,
      {
        status: z
          .enum(['all', ...ACTION_STATUSES] as [string, ...string[]])
          .optional()
          .describe("open (default), done, dropped, or 'all'."),
        threadId: z.string().optional().describe('Only the actions of this thread.'),
        group: z.string().optional().describe('Only the actions of this group.'),
        membrane: z.string().optional().describe("The membrane id. Default: this thread's membrane.")
      },
      async (args) => {
        const found = await list({
          ...(args.membrane?.trim() ? { membrane: args.membrane.trim() } : {}),
          status: (args.status ?? 'open') as ActionStatus | 'all',
          calledBy: threadId
        })
        const thread = args.threadId?.trim()
        const group = args.group?.trim()
        return okJson(found.filter((a) => (!thread || a.threadId === thread) && (!group || a.group === group)))
      }
    ),
    tool(
      'action_open',
      ACTION_OPEN_DESCRIPTION,
      {
        what: z.string().trim().min(1).describe('The task, as one line.'),
        why: body('Why it matters now: a few lines of markdown with concrete facts. Required.'),
        how: body('How to do it: markdown steps, commands, links or files. Required.'),
        source: z
          .object({
            kind: z.enum(DECISION_SOURCE_KINDS as [string, ...string[]]),
            ref: z.string().trim().min(1).describe('A plan path, thread id, node id, or free text.'),
            label: z.string().optional().describe('How to show it, e.g. the plan title.')
          })
          .optional()
          .describe('Where the action came up.'),
        group: z.string().optional().describe('A group name shared by related actions.'),
        threadId: z.string().optional().describe('The thread the action belongs to. Default: this thread.'),
        membrane: z.string().optional().describe("The membrane id. Default: this thread's membrane.")
      },
      async (args) =>
        okJson(
          await open({
            what: args.what,
            why: args.why,
            how: args.how,
            ...(args.source ? { source: args.source as DecisionSource } : {}),
            ...(args.group?.trim() ? { group: args.group } : {}),
            threadId: args.threadId?.trim() || threadId,
            ...(args.membrane?.trim() ? { membrane: args.membrane.trim() } : {}),
            createdBy: threadId
          })
        )
    ),
    tool(
      'action_update',
      ACTION_UPDATE_DESCRIPTION,
      {
        id: z.string().trim().min(1).describe('The action id (forge-action://…).'),
        what: z.string().trim().min(1).optional().describe('The new one-line task.'),
        why: z.string().trim().min(1).optional().describe('The new why (markdown).'),
        how: z.string().trim().min(1).optional().describe('The new how (markdown).'),
        group: z.string().optional().describe('A new group name.')
      },
      async (args) => {
        const { id, ...fields } = args
        if (!Object.values(fields).some((v) => v !== undefined)) throw new Error('Give at least one field to change.')
        return okJson(await update({ id, ...fields }))
      }
    ),
    tool(
      'action_done',
      ACTION_DONE_DESCRIPTION,
      {
        id: z.string().trim().min(1).describe('The action id (forge-action://…).'),
        status: z.enum(['done', 'dropped']).optional().describe('How it ended. Default: done.'),
        note: z.string().optional().describe('How it ended, in a line.')
      },
      async (args) => okJson(await done(args.id, args.status ?? 'done', args.note?.trim() || undefined))
    )
  ]
}
