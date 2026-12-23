// Actions: things to do that agents (action_open) or the user leave in the Forge.
// Like decisions without options: each has a what, why and how, and closing one
// (done or dropped) sends nothing. The user can ask a question about an action;
// it goes to the action's thread as one message. Stored in the Forge meta store
// through the TaskPort, per membrane.

import { randomUUID } from 'node:crypto'
import type { Action, ActionDelivery, ActionStatus, DecisionSource, TaskPort } from '@sovereign/core'
import { bad, cleanSource, DecisionError, isText, oneLine } from './decisions.js'

export interface ActionInput {
  what: string
  why?: string
  how?: string
  source?: DecisionSource
  group?: string
  threadId?: string
  /** A thread id, or 'user'. */
  createdBy?: string
}

/** Fields an edit may change; null (or '') clears group and threadId, and empties why and how. */
export interface ActionPatch {
  what?: string
  why?: string | null
  how?: string | null
  group?: string | null
  threadId?: string | null
}

export interface ActionAskResult {
  action: Action
  delivery: ActionDelivery
}

export interface ActionService {
  /** `status` 'all' (default) lists every status; newest first. */
  list(membrane: string, status?: ActionStatus | 'all'): Promise<Action[]>
  open(membrane: string, input: ActionInput): Promise<Action>
  update(membrane: string, id: string, patch: ActionPatch): Promise<Action>
  /** Mark an open action done or dropped, with an optional note. Sends nothing. The membrane, when given, must be the action's. */
  close(id: string, status: 'done' | 'dropped', note?: string, membrane?: string): Promise<Action>
  /** Send the action's thread a question about it. An action with no thread cannot be asked (400). */
  ask(membrane: string, id: string, question: string): Promise<ActionAskResult>
  /** Ask the action's thread to fill in why and how. An action with no thread gets nothing (400). */
  requestDetails(membrane: string, id: string): Promise<ActionAskResult>
}

export interface ActionServiceDeps {
  tasks: Pick<TaskPort, 'listActions' | 'getAction' | 'putAction'>
  /** Delivers a message into a thread as a user message (the chat queue). */
  send(threadId: string, text: string): Promise<void>
  /** Called with the membrane after every change (forge.updated). */
  changed(membrane: string): void
  now?: () => number
}

export const ACTION_ID_PREFIX = 'forge-action://'

export function newActionId(membrane: string): string {
  return `${ACTION_ID_PREFIX}${encodeURIComponent(membrane)}/${randomUUID()}`
}

/** The membrane an action id names, or undefined for an id of another shape. */
export function membraneOfActionId(id: string): string | undefined {
  if (!id.startsWith(ACTION_ID_PREFIX)) return undefined
  const rest = id.slice(ACTION_ID_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return undefined
  try {
    return decodeURIComponent(rest.slice(0, slash))
  } catch {
    return undefined
  }
}

const EMPTY = '(not filled in yet)'

function describe(a: Pick<Action, 'id' | 'what' | 'why' | 'how'>): string[] {
  return [`Action: ${a.id}`, `What: ${a.what}`, `Why: ${a.why.trim() || EMPTY}`, `How: ${a.how.trim() || EMPTY}`]
}

/**
 * The message a thread gets when the user asks about one of its actions:
 *
 *   [Question about an action]
 *   Action: <id> / What / Why / How
 *
 *   Question: <question>
 *
 *   <how to answer>
 */
export function formatActionQuestion(a: Pick<Action, 'id' | 'what' | 'why' | 'how'>, question: string): string {
  return [
    '[Question about an action]',
    ...describe(a),
    '',
    `Question: ${question.trim()}`,
    '',
    'Answer in chat. If the answer changes the action, update it with action_update.'
  ].join('\n')
}

/** The message a thread gets when an action was added with a note only: fill in why and how. */
export function formatActionFill(a: Pick<Action, 'id' | 'what' | 'why' | 'how'>): string {
  return [
    '[Action to fill in]',
    ...describe(a),
    '',
    'The user added this action by voice. Work out why it matters and how to do it, then call action_update with the action id and both `why` and `how` (concrete markdown). Add `what` too if it needs a clearer one-liner. Reply in chat only if you need something from the user.'
  ].join('\n')
}

export function createActionService(deps: ActionServiceDeps): ActionService {
  const now = deps.now ?? Date.now
  const iso = () => new Date(now()).toISOString()
  const needMembrane = (membrane: string) => {
    if (!isText(membrane)) throw bad('membrane is required')
    return membrane
  }
  const find = async (membrane: string, id: string): Promise<Action> => {
    const a = await deps.tasks.getAction(id)
    if (!a || a.membrane !== membrane) throw new DecisionError(`no action ${id} in ${membrane}`, 404)
    return a
  }
  const text = (v: unknown, name: string): string | undefined => {
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string') throw bad(`${name} must be a string`)
    return v.trim() || undefined
  }
  /** Applies a nullable one-line field: undefined keeps it, null or '' clears it. */
  const applyLine = (a: Action, key: 'group' | 'threadId', v: unknown) => {
    if (v === undefined) return
    const t = text(v, key)
    if (t) a[key] = oneLine(t)
    else delete a[key]
  }
  /** Applies a markdown field: undefined keeps it, null or '' empties it. */
  const applyBody = (a: Action, key: 'why' | 'how', v: unknown) => {
    if (v === undefined) return
    a[key] = text(v, key) ?? ''
  }
  const deliver = async (a: Action, message: string): Promise<ActionAskResult> => {
    if (!a.threadId) throw bad('This action has no thread. Pick a thread for it first.')
    try {
      await deps.send(a.threadId, message)
    } catch (err) {
      throw new DecisionError(`Could not reach the thread: ${(err as Error)?.message ?? String(err)}`, 502)
    }
    return { action: a, delivery: { threadId: a.threadId, sent: true } }
  }

  return {
    async list(membrane, status = 'all') {
      const all = await deps.tasks.listActions(needMembrane(membrane))
      return all
        .filter((a) => status === 'all' || a.status === status)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    },

    async open(membrane, input) {
      needMembrane(membrane)
      if (!isText(input.what)) throw bad('what is required')
      const source = cleanSource(input.source)
      const a: Action = {
        id: newActionId(membrane),
        membrane,
        what: oneLine(input.what),
        why: '',
        how: '',
        status: 'open',
        createdAt: iso()
      }
      applyBody(a, 'why', input.why)
      applyBody(a, 'how', input.how)
      if (source) a.source = source
      applyLine(a, 'group', input.group)
      applyLine(a, 'threadId', input.threadId)
      const by = text(input.createdBy, 'createdBy')
      if (by) a.createdBy = by
      const saved = await deps.tasks.putAction(a)
      deps.changed(membrane)
      return saved
    },

    async update(membrane, id, patch) {
      const a = await find(needMembrane(membrane), id)
      if (patch.what !== undefined) {
        if (!isText(patch.what)) throw bad('what cannot be empty')
        a.what = oneLine(patch.what)
      }
      applyBody(a, 'why', patch.why)
      applyBody(a, 'how', patch.how)
      applyLine(a, 'group', patch.group)
      applyLine(a, 'threadId', patch.threadId)
      const saved = await deps.tasks.putAction(a)
      deps.changed(membrane)
      return saved
    },

    async close(id, status, note, membrane) {
      if (!isText(id)) throw bad('id is required')
      if (status !== 'done' && status !== 'dropped') throw bad('status must be done or dropped')
      const a = await deps.tasks.getAction(id)
      if (!a || (membrane !== undefined && a.membrane !== membrane))
        throw new DecisionError(`no action ${id}${membrane ? ` in ${membrane}` : ''}`, 404)
      if (a.status !== 'open') throw new DecisionError(`already ${a.status}: ${a.what}`, 409)
      const closed: Action = { ...a, status, doneAt: iso() }
      const n = text(note, 'note')
      if (n) closed.note = n
      const saved = await deps.tasks.putAction(closed)
      deps.changed(a.membrane)
      return saved
    },

    async ask(membrane, id, question) {
      needMembrane(membrane)
      if (!isText(question)) throw bad('question is required')
      const a = await find(membrane, id)
      return deliver(a, formatActionQuestion(a, question))
    },

    async requestDetails(membrane, id) {
      needMembrane(membrane)
      const a = await find(membrane, id)
      return deliver(a, formatActionFill(a))
    }
  }
}
