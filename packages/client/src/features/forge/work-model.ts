// The Work tab as plain functions: where a thread's PR or issue stands, and the order the list shows them in.
// The "needs you" and "waiting" rules are the Review view's (review-model.ts), not a second copy.

import { isWaiting, needsYou } from '../review/review-model.js'
import type { ReviewPr } from '../review/api.js'
import type { StateWord } from './state-words.js'

/** One item the thread owns, as GET /api/threads/:id/items answers (packages/server/src/routes/thread-items.ts). */
export interface WorkItem {
  taskId: string
  kind: 'pr' | 'issue'
  repo: string
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  checks?: 'pending' | 'passing' | 'failing' | 'unknown'
  review?: 'approved' | 'changes_requested' | 'review_required' | 'unknown'
  /** The one-line status the agent working on it wrote. */
  transientState: string | null
  /** Comments at the last poll (the total, not only unresolved ones). */
  comments?: number
  events: string[]
  /** ISO time of the last action by anyone. */
  activityAt?: string
  /** ISO time of the last action by our own login that the poll can date. */
  ownActivityAt?: string
  /** false = conflicts with the base. */
  mergeable?: boolean
  /** The item's Forge node; null while no sync holds it. */
  nodeId?: string | null
  /** The membrane to read the node in. */
  membrane?: string | null
}

export type WorkSort = 'priority' | 'activity' | 'own'

export const WORK_SORTS: ReadonlyArray<{ id: WorkSort; label: string }> = [
  { id: 'priority', label: 'Priority' },
  { id: 'activity', label: 'Latest activity' },
  { id: 'own', label: 'Latest by us' }
]

export type WorkGroup = 'needs-you' | 'ready' | 'in-progress' | 'done'

export const WORK_GROUPS: ReadonlyArray<{ id: WorkGroup; label: string }> = [
  { id: 'needs-you', label: 'Needs you' },
  { id: 'ready', label: 'Ready' },
  { id: 'in-progress', label: 'In progress' },
  { id: 'done', label: 'Done' }
]

const reviewState = (i: WorkItem): ReviewPr['reviewState'] =>
  i.review === 'approved' || i.review === 'changes_requested'
    ? i.review
    : i.review === 'review_required'
      ? 'pending'
      : null

const standing = (i: WorkItem) => ({
  checks: i.checks ?? null,
  reviewState: reviewState(i),
  mergeable: i.mergeable ?? null
})

export const isDone = (i: WorkItem): boolean => i.state === 'merged' || i.state === 'closed'

/**
 * Where an item stands. Done: merged or closed. Needs you: CI failing, changes requested or conflicts. Ready: an open PR
 * (not a draft) with passing CI and no review pending. Everything else is in progress: drafts, CI or review pending,
 * CI not reported, and issues.
 */
export function workGroup(i: WorkItem): WorkGroup {
  if (isDone(i)) return 'done'
  const s = standing(i)
  if (i.kind === 'pr' && needsYou(s)) return 'needs-you'
  if (i.kind === 'pr' && i.state === 'open' && s.checks === 'passing' && !isWaiting(s)) return 'ready'
  return 'in-progress'
}

/** The Forge's state word of an item (state-words.ts), so its colour is the Forge's. */
export function workStateWord(i: WorkItem): StateWord {
  if (i.state === 'merged') return 'Done'
  if (i.state === 'closed') return 'Closed'
  if (i.kind === 'issue') return 'In progress'
  if (i.state === 'draft') return 'Draft'
  return i.review === 'approved' ? 'Approved' : 'In review'
}

const time = (iso: string | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isNaN(t) ? null : t
}

/** Newest first; an item with no time sorts last; ties go to the higher number. */
function byTime(pick: (i: WorkItem) => string | undefined) {
  return (a: WorkItem, b: WorkItem): number => {
    const ta = time(pick(a))
    const tb = time(pick(b))
    if (ta === null && tb !== null) return 1
    if (tb === null && ta !== null) return -1
    return (tb ?? 0) - (ta ?? 0) || b.number - a.number
  }
}

const anyone = byTime((i) => i.activityAt)
const us = byTime((i) => i.ownActivityAt)

export interface WorkSection {
  id: WorkGroup | 'all'
  /** Empty for the one section of a flat list. */
  label: string
  items: WorkItem[]
}

/**
 * The list in sections. Priority: the groups in order, the latest activity first inside each. Latest activity (by
 * anyone) and Latest by us: one flat list of the pending items in that order. Finished items are the last section in
 * every sort, newest first.
 */
export function workSections(items: WorkItem[], sort: WorkSort): WorkSection[] {
  const pending = items.filter((i) => !isDone(i))
  const done = items.filter(isDone).sort(anyone)
  const doneSection: WorkSection[] = done.length ? [{ id: 'done', label: 'Done', items: done }] : []
  if (sort !== 'priority') {
    const flat = pending.sort(sort === 'own' ? us : anyone)
    return [...(flat.length ? [{ id: 'all' as const, label: '', items: flat }] : []), ...doneSection]
  }
  return [
    ...WORK_GROUPS.filter((g) => g.id !== 'done').flatMap((g): WorkSection[] => {
      const mine = pending.filter((i) => workGroup(i) === g.id).sort(anyone)
      return mine.length ? [{ id: g.id, label: g.label, items: mine }] : []
    }),
    ...doneSection
  ]
}

/** Items that are not finished: the Work tab's count. */
export const openWorkCount = (items: WorkItem[]): number => items.filter((i) => !isDone(i)).length

const MINUTE = 60_000

/** "just now", "5m ago", "3h ago", "2d ago"; empty when the time is unknown. */
export function ago(iso: string | undefined, now: number): string {
  const t = time(iso)
  if (t === null) return ''
  const diff = Math.max(0, now - t)
  if (diff < MINUTE) return 'just now'
  if (diff < 60 * MINUTE) return `${Math.floor(diff / MINUTE)}m ago`
  if (diff < 24 * 60 * MINUTE) return `${Math.floor(diff / (60 * MINUTE))}h ago`
  return `${Math.floor(diff / (24 * 60 * MINUTE))}d ago`
}
