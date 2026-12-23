// The Actions list's logic, apart from the view: filters, sections, counts and the
// add form's rules. An action is a decision without options: a what, a why and a how.

import type { Action } from '@sovereign/core'
import { NONE, threadLabel, type ThreadName } from './decisions-model.js'

/** 'done' covers every closed action (done or dropped). */
export type ActionStatusFilter = 'open' | 'done' | 'all'
export const ACTION_STATUS_FILTERS: ActionStatusFilter[] = ['open', 'done', 'all']
export const ACTION_STATUS_LABELS: Record<ActionStatusFilter, string> = { open: 'Open', done: 'Done', all: 'All' }

export interface ActionFilters {
  status: ActionStatusFilter
  q: string
  /** Thread ids; NONE = no thread. Empty: every thread. */
  threads: string[]
}

export const DEFAULT_ACTION_FILTERS: ActionFilters = { status: 'open', q: '', threads: [] }

export function filterActions(list: Action[], f: ActionFilters, name: ThreadName = () => undefined): Action[] {
  const q = f.q.trim().toLowerCase()
  return list.filter((a) => {
    if (f.status === 'open' && a.status !== 'open') return false
    if (f.status === 'done' && a.status === 'open') return false
    if (f.threads.length && !f.threads.includes(a.threadId ?? NONE)) return false
    if (!q) return true
    const hay = [a.what, a.why, a.how, a.group ?? '', a.threadId ? (name(a.threadId) ?? '') : '']
      .join('\n')
      .toLowerCase()
    return hay.includes(q)
  })
}

/** Open actions first (newest first), then closed ones by when they closed. */
export function sortActions(list: Action[]): Action[] {
  const open = list.filter((a) => a.status === 'open').sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const closed = list
    .filter((a) => a.status !== 'open')
    .sort((a, b) => (b.doneAt ?? b.createdAt).localeCompare(a.doneAt ?? a.createdAt))
  return [...open, ...closed]
}

export const openActionCount = (list: Action[]): number => list.filter((a) => a.status === 'open').length

/** Every action (any status) of the thread, newest first. */
export const actionsOfThread = (all: Action[], threadId: string | null | undefined): Action[] =>
  threadId ? all.filter((a) => a.threadId === threadId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : []

/** How many open actions belong to the thread. */
export const openActionCountForThread = (all: Action[], threadId: string | null | undefined): number =>
  openActionCount(actionsOfThread(all, threadId))

export interface ActionThreadSection {
  /** The thread id; NONE for actions without one. */
  key: string
  label: string
  items: Action[]
}

export interface ActionMembraneSection {
  key: string
  label: string
  color?: string
  threads: ActionThreadSection[]
}

/**
 * Membrane sections, each split by thread. With `showMembranes` false the
 * membrane level collapses to one section. Threads come in order of their newest
 * action; "No thread" goes last. Empty sections are left out.
 */
export function sectionActions(
  list: Action[],
  opts: {
    name?: ThreadName
    membranes?: Array<{ id: string; name: string; color?: string }>
    showMembranes?: boolean
  } = {}
): ActionMembraneSection[] {
  const name = opts.name ?? (() => undefined)
  const sorted = sortActions(list)
  const byMembrane = new Map<string, Action[]>()
  for (const a of sorted) {
    const key = opts.showMembranes === false ? '' : a.membrane
    byMembrane.set(key, [...(byMembrane.get(key) ?? []), a])
  }
  const order = (opts.membranes ?? []).map((m) => m.id)
  const keys = [...byMembrane.keys()].sort((a, b) => {
    const ia = order.indexOf(a)
    const ib = order.indexOf(b)
    return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib)
  })
  return keys.map((key) => {
    const meta = opts.membranes?.find((m) => m.id === key)
    const items = byMembrane.get(key) ?? []
    const byThread = new Map<string, Action[]>()
    for (const a of items) byThread.set(a.threadId ?? NONE, [...(byThread.get(a.threadId ?? NONE) ?? []), a])
    const threads = [...byThread.entries()]
      .map(([k, xs]) => ({ key: k, label: threadLabel(k === NONE ? undefined : k, name), items: xs }))
      .sort((a, b) => (a.key === NONE ? 1 : 0) - (b.key === NONE ? 1 : 0))
    return { key, label: meta?.name ?? key, ...(meta?.color ? { color: meta.color } : {}), threads }
  })
}

/** Thread filter options with how many actions each holds. */
export function actionThreadOptions(
  list: Action[],
  picked: string[],
  name: ThreadName = () => undefined
): Array<{ value: string; label: string; count: number }> {
  const counts = new Map<string, number>()
  for (const a of list) counts.set(a.threadId ?? NONE, (counts.get(a.threadId ?? NONE) ?? 0) + 1)
  for (const p of picked) if (!counts.has(p)) counts.set(p, 0)
  return [...counts.entries()]
    .map(([value, count]) => ({ value, label: threadLabel(value === NONE ? undefined : value, name), count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }))
}

/** Every action of the given membranes; a membrane that fails leaves the others and is named in `error`. */
export async function loadActionsAcross(
  membranes: string[],
  fetchOne: (membrane: string) => Promise<Action[]>,
  membraneName: (id: string) => string | undefined = () => undefined
): Promise<{ actions: Action[]; error: string | null }> {
  const results = await Promise.allSettled(membranes.map((m) => fetchOne(m)))
  const actions: Action[] = []
  const errors: string[] = []
  results.forEach((r, i) => {
    const m = membranes[i]
    if (r.status === 'fulfilled') actions.push(...r.value.map((a) => (a.membrane ? a : { ...a, membrane: m })))
    else {
      const msg = r.reason instanceof Error ? r.reason.message : String(r.reason)
      errors.push(membranes.length > 1 ? `${membraneName(m) ?? m}: ${msg}` : msg)
    }
  })
  return { actions, error: errors.length ? errors.join('; ') : null }
}

/** What the add form holds. */
export interface ActionDraft {
  what: string
  why: string
  how: string
  /** A thread id, or NONE for none. */
  threadId: string
}

export const EMPTY_ACTION_DRAFT: ActionDraft = { what: '', why: '', how: '', threadId: NONE }

/**
 * Save needs a what. With no thread, why and how must be filled in too, since no
 * thread can fill them later; with a thread, empty ones are filled in by it.
 */
export function canSaveAction(d: ActionDraft): boolean {
  if (!d.what.trim()) return false
  if (d.threadId !== NONE) return true
  return !!d.why.trim() && !!d.how.trim()
}

/** The text under Save while it is disabled, or null. */
export function saveHint(d: ActionDraft): string | null {
  if (canSaveAction(d)) return null
  if (!d.what.trim()) return 'Say what to do.'
  return 'Fill in why and how, or pick a thread to fill them in.'
}

export interface AddActionBody {
  what: string
  why?: string
  how?: string
  threadId?: string
  /** Ask the thread to fill in why and how. */
  fill?: boolean
}

/** The POST body of the add form. A thread with an empty why or how is asked to fill them in. */
export function addActionBody(d: ActionDraft): AddActionBody {
  const body: AddActionBody = { what: d.what.trim() }
  if (d.why.trim()) body.why = d.why.trim()
  if (d.how.trim()) body.how = d.how.trim()
  if (d.threadId !== NONE) {
    body.threadId = d.threadId
    if (!body.why || !body.how) body.fill = true
  }
  return body
}

/** The POST body of the one-shot Dictate: the spoken text as the what, the thread (if any) fills in the rest. */
export function dictatedActionBody(text: string, threadId: string | null | undefined): AddActionBody | null {
  const what = text.trim().replace(/\s+/g, ' ')
  if (!what) return null
  return threadId ? { what, threadId, fill: true } : null
}

/** Whether a one-shot dictation can be saved: it needs a thread to fill in why and how. */
export const canDictateAction = (threadId: string | null | undefined): boolean => !!threadId

/** The note under a sent question or fill request. */
export function sentLabel(threadId: string, name: ThreadName): string {
  return `Sent to ${threadLabel(threadId, name)}`
}
