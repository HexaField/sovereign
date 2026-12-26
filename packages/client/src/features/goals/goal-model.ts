// The goal feed's pure logic: the card's words, the order, the goal tree, the concept groups and "since you looked".
// The server computes the state; this file only arranges and words it. (Plan: goal-state-feed.md §5.)

import type { GoalAssessment, GoalSource, GoalStatus, GoalView } from '@sovereign/core'

/** The intention as the route sends it: read live from its source. */
export interface GoalIntention {
  text: string
  source: GoalSource
  at?: string
}

/** One card from `GET /api/goals`: the view, its live intention and the "being updated" marker. */
export type Goal = GoalView & { intention?: GoalIntention; behind: boolean }

export const STATUS_LABEL: Record<GoalStatus, string> = {
  not_started: 'Not started',
  on_track: 'On track',
  blocked: 'Blocked',
  drifted: 'May have drifted',
  done: 'Done',
  paused: 'Paused'
}

/** A confidence under this is "not sure yet" (the server's `MIN_CONFIDENCE`). */
export const UNSURE_BELOW = 0.6

const rank = (g: Pick<Goal, 'status'>): number => (g.status === 'blocked' ? 0 : g.status === 'drifted' ? 1 : 2)

/** Blocked first, then drifted, then the rest by title. Never by last activity. */
export function sortGoals<T extends Pick<Goal, 'status' | 'title'>>(goals: readonly T[]): T[] {
  return [...goals].sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title))
}

export interface GoalNode {
  goal: Goal
  children: GoalNode[]
}

/** The cards in the shape of the goal tree. A goal whose parent has no card is a root. Each level is sorted. */
export function goalTree(goals: readonly Goal[]): GoalNode[] {
  const ids = new Set(goals.map((g) => g.id))
  const kids = new Map<string, Goal[]>()
  const roots: Goal[] = []
  for (const g of goals) {
    if (g.parent && ids.has(g.parent) && g.parent !== g.id) kids.set(g.parent, [...(kids.get(g.parent) ?? []), g])
    else roots.push(g)
  }
  const build = (g: Goal, seen: Set<string>): GoalNode => ({
    goal: g,
    children: seen.has(g.id) ? [] : sortGoals(kids.get(g.id) ?? []).map((c) => build(c, new Set(seen).add(g.id)))
  })
  return sortGoals(roots).map((g) => build(g, new Set()))
}

export const NO_CONCEPT_LABEL = 'No concept yet'

/** "org/app:perspectives/local-first.md" is "Local first". */
export function conceptLabel(page: string): string {
  const file =
    page
      .slice(page.indexOf(':') + 1)
      .split('/')
      .pop() ?? page
  const words = file.replace(/\.md$/i, '').replace(/[-_]+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : page
}

export interface ConceptGroup {
  key: string
  label: string
  goals: Goal[]
}

/** The cards grouped under the concept pages of their target concepts. A goal appears under each of its pages. */
export function conceptGroups(goals: readonly Goal[]): ConceptGroup[] {
  const groups = new Map<string, ConceptGroup>()
  const none: Goal[] = []
  for (const g of sortGoals(goals)) {
    if (!g.targetConcepts.length) none.push(g)
    for (const page of g.targetConcepts) {
      const group = groups.get(page) ?? { key: page, label: conceptLabel(page), goals: [] }
      group.goals.push(g)
      groups.set(page, group)
    }
  }
  const out = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label))
  return none.length ? [...out, { key: '', label: NO_CONCEPT_LABEL, goals: none }] : out
}

export function progressWords(g: Pick<Goal, 'progressDone' | 'progressTotal' | 'progressBlocked'>): {
  done: string
  blocked?: string
} {
  if (g.progressTotal === 0) return { done: 'No work yet' }
  return {
    done: `${g.progressDone} of ${g.progressTotal} done`,
    ...(g.progressBlocked > 0 ? { blocked: `${g.progressBlocked} blocked` } : {})
  }
}

/** A record's snapshot in one phrase: "Blocked, 5 of 9 done". */
export function recordWords(r: Pick<GoalAssessment, 'status' | 'progressDone' | 'progressTotal'>): string {
  const status = STATUS_LABEL[r.status]
  return r.progressTotal > 0 ? `${status}, ${r.progressDone} of ${r.progressTotal} done` : status
}

export interface Attention {
  kind: 'blocker' | 'drift' | 'question'
  text: string
}

/** What needs a look: the top blocker, the drift claim, an open question. Each only when present. */
export function attentionOf(g: Goal): Attention[] {
  const out: Attention[] = []
  const blocker = g.blockers[0]?.text
  if (blocker) out.push({ kind: 'blocker', text: blocker })
  const drift = g.assessment?.drift
  if (drift && drift.level !== 'none' && drift.text) out.push({ kind: 'drift', text: drift.text })
  const question = g.openQuestions[0]?.text
  if (question) out.push({ kind: 'question', text: question })
  return out
}

export const isUnsure = (g: Goal): boolean => !!g.assessment && g.assessment.confidence < UNSURE_BELOW

const NOW_STATE: Record<GoalStatus, string> = {
  not_started: 'Not started.',
  on_track: 'Now on track.',
  blocked: 'Now blocked.',
  drifted: 'Marked as drifted.',
  done: 'Now done.',
  paused: 'Now paused.'
}

type Snapshot = Pick<GoalAssessment, 'status' | 'progressDone' | 'drift'>

/** The newest record at or before the seen time, from records newest first. */
export function baselineFor(records: readonly GoalAssessment[], seen: string): GoalAssessment | undefined {
  const at = Date.parse(seen)
  if (Number.isNaN(at)) return undefined
  return records.find((r) => Date.parse(r.assessedAt) <= at)
}

const drifting = (s: Snapshot): boolean => !!s.drift && s.drift.level !== 'none'

/** The newest state against the one the reader saw: "3 more done. Now blocked." One line, never a list of events. */
export function sinceYouLooked(newest: Snapshot | undefined, baseline: Snapshot | undefined): string | undefined {
  if (!newest || !baseline || newest === baseline) return undefined
  const parts: string[] = []
  const done = newest.progressDone - baseline.progressDone
  if (done > 0) parts.push(`${done} more done.`)
  else if (done < 0) parts.push(`${-done} fewer done.`)
  if (newest.status !== baseline.status) parts.push(NOW_STATE[newest.status])
  if (drifting(newest) && !drifting(baseline)) parts.push('Drift found.')
  return parts.length ? parts.join(' ') : undefined
}

// ── The seen time: local to this browser, one per goal. It is never shared. ──

const SEEN_KEY = 'sovereign:goals:seen:'

export function readSeen(goalId: string): string | undefined {
  try {
    return localStorage.getItem(SEEN_KEY + goalId) ?? undefined
  } catch {
    return undefined
  }
}

export function writeSeen(goalId: string, at: string): void {
  try {
    localStorage.setItem(SEEN_KEY + goalId, at)
  } catch {
    /* storage full or disabled */
  }
}

export const SOURCE_LABEL: Record<GoalSource['kind'], (ref: string) => string> = {
  stream: () => 'Work stream description',
  plan: (ref) => `Plan ${ref.replace(/^plan:/, '')}`,
  thread: () => 'First message of a thread',
  membrane: () => 'Project notes'
}
