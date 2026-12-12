// Filters — pure. Values within one filter OR together; filters AND together.
// Non-matching nodes hide (a focus dims, see focus.ts). Selected epics
// (`workstreams`) are not a filter here: they focus the canvas (streamFocus,
// epics-model.ts), so their members' neighbours can show too.

import type { AgentOverlay, ForgeFilters, WorkEdge, WorkNode } from '@sovereign/core'
import { CURRENT_SPRINT, leafState, sprintOf, WORK_CATEGORIES } from '@sovereign/core/forge'
import { DAY_MS, isDone } from './layout.js'
import { resolveSprint, sprintLabel } from './sprint-model.js'
import { CATEGORY_LABELS } from './style.js'

export interface FilterContext {
  /** The membrane's forge login, for "requested from me". */
  me?: string
  overlays?: Map<string, AgentOverlay>
  now: number
  /** Streams hidden as paused (`pausedStreams`): an item they alone own hides with them. */
  pausedStreams?: Set<string>
}

export interface FilterResult {
  /** Nodes that pass every filter: the ones drawn at all. */
  visible: Set<string>
}

const some = <T>(want: T[] | undefined, have: T[]): boolean => !want?.length || have.some((v) => want.includes(v))
const one = <T>(want: T[] | undefined, have: T | undefined): boolean =>
  !want?.length || (have !== undefined && want.includes(have))

export function nodeText(n: WorkNode): string {
  return [
    n.title,
    n.number !== undefined ? `#${n.number}` : '',
    n.repo ?? '',
    n.branch?.head ?? '',
    n.author ?? '',
    ...n.labels
  ]
    .join(' ')
    .toLowerCase()
}

export function agentMatches(f: ForgeFilters['agent'], o: AgentOverlay | undefined): boolean {
  if (!f) return true
  if (!o) return false
  if (f === 'any') return !!o.thread || o.subagents.length > 0
  if (f === 'waiting-ci') return o.waitingOn === 'ci' || Boolean(o.prWatch?.ciWaiting)
  return o.waitingOn === 'review'
}

/** "Not in a tree": an open PR or issue that no (served) work stream owns. */
export function isOrphan(n: WorkNode): boolean {
  const open =
    n.kind === 'change' ? n.state === 'open' || n.state === 'draft' : n.kind === 'issue' && n.state === 'open'
  return open && n.workstreams.length === 0
}

/** Whether the user can pause the node, or resume it: an open PR, issue or task, or one already paused. */
export function pausable(n: WorkNode): boolean {
  return n.paused === true || leafState(n) === 'open'
}

/** Set aside, so hidden unless `showPaused`: a paused item, or one owned only by paused streams. */
export function isPausedOut(n: WorkNode, f: ForgeFilters, ctx: FilterContext): boolean {
  if (f.showPaused) return false
  if (n.paused) return true
  const hidden = ctx.pausedStreams
  return !!hidden?.size && n.workstreams.length > 0 && n.workstreams.every((id) => hidden.has(id))
}

/** The search text matches the node: every word of it is in `nodeText`. Blank text matches nothing. */
function matchesText(n: WorkNode, text: string | undefined): boolean {
  const q = text?.trim().toLowerCase()
  if (!q) return false
  const hay = nodeText(n)
  return q.split(/\s+/).every((w) => hay.includes(w))
}

/** Finished work, hidden unless `showClosed` or the search text matches it (history search finds old items). */
export function isClosedOut(n: WorkNode, f: ForgeFilters): boolean {
  return !f.showClosed && isDone(n) && !matchesText(n, f.text)
}

export function matchesFilters(n: WorkNode, f: ForgeFilters, ctx: FilterContext): boolean {
  if (!one(f.repos, n.repo)) return false
  if (!one(f.kinds, n.kind)) return false
  // An uncategorised node passes no category filter.
  if (!one(f.categories, n.category)) return false
  if (!one(f.authors, n.author)) return false
  if (!some(f.assignees, n.assignees)) return false
  if (
    !some(
      f.reviewers,
      n.reviewers.map((r) => r.login)
    )
  )
    return false
  if (f.requestedFromMe && !(ctx.me && n.reviewers.some((r) => r.login === ctx.me && r.state === 'requested')))
    return false
  if (!some(f.labels, n.labels)) return false
  // A node with no sprint passes no sprint filter.
  if (f.sprints?.length && !f.sprints.some((s) => resolveSprint(s, ctx.now) === n.sprint)) return false
  if (!agentMatches(f.agent, ctx.overlays?.get(n.id))) return false
  if (f.orphans && !isOrphan(n)) return false
  if (f.updatedWithinDays !== undefined && f.updatedWithinDays > 0) {
    const t = Date.parse(n.updatedAt)
    if (!Number.isFinite(t) || t < ctx.now - f.updatedWithinDays * DAY_MS) return false
  }
  if (f.text?.trim() && !matchesText(n, f.text)) return false
  return true
}

export function applyFilters(nodes: WorkNode[], f: ForgeFilters, ctx: FilterContext): FilterResult {
  // Paused and closed work is hidden, not dimmed
  const visible = new Set<string>()
  for (const n of nodes)
    if (!isPausedOut(n, f, ctx) && !isClosedOut(n, f) && matchesFilters(n, f, ctx)) visible.add(n.id)
  return { visible }
}

/** True when the filters narrow anything. */
export function hasActiveFilters(f: ForgeFilters): boolean {
  return (
    !!f.repos?.length ||
    !!f.kinds?.length ||
    !!f.categories?.length ||
    !!f.authors?.length ||
    !!f.assignees?.length ||
    !!f.reviewers?.length ||
    !!f.requestedFromMe ||
    !!f.labels?.length ||
    !!f.sprints?.length ||
    !!f.workstreams?.length ||
    !!f.epicStatus?.length ||
    !!f.agent ||
    !!f.orphans ||
    !!f.updatedWithinDays ||
    !!f.text?.trim()
  )
}

export type ListFilterKey =
  | 'repos'
  | 'kinds'
  | 'categories'
  | 'authors'
  | 'assignees'
  | 'reviewers'
  | 'labels'
  | 'sprints'
  | 'workstreams'
  | 'epicStatus'

/** Add the value to a list filter, or take it out if present; an emptied list is removed. */
export function toggleFilterValue(f: ForgeFilters, key: ListFilterKey, value: string): ForgeFilters {
  const cur = (f[key] as string[] | undefined) ?? []
  const next = cur.includes(value) ? cur.filter((v) => v !== value) : [...cur, value]
  const out = { ...f } as Record<string, unknown>
  if (next.length) out[key] = next
  else delete out[key]
  return out as ForgeFilters
}

/** Drop every filter and the epic selection; the display toggles (paused, closed, empty plans, epic neighbours, owned + related) stay. */
export function clearFilters(f: ForgeFilters): ForgeFilters {
  return {
    ...(f.showPaused ? { showPaused: true } : {}),
    ...(f.showClosed ? { showClosed: true } : {}),
    ...(f.showEmpty ? { showEmpty: true } : {}),
    ...(f.epicNeighbours === false ? { epicNeighbours: false } : {}),
    ...(f.epicRelated ? { epicRelated: true } : {})
  }
}

export interface FilterOption {
  value: string
  label: string
  count: number
}

export interface FilterOptions {
  repos: FilterOption[]
  kinds: FilterOption[]
  /** All four categories, always, in WORK_CATEGORIES order (the chip group next to Type). */
  categories: FilterOption[]
  authors: FilterOption[]
  assignees: FilterOption[]
  reviewers: FilterOption[]
  labels: FilterOption[]
  /** "This sprint" (`CURRENT_SPRINT`) first, always, then the other sprints of the loaded nodes in date order. */
  sprints: FilterOption[]
}

export type OptionKey = keyof FilterOptions

/** The Type menu: a node kind's plural label, in menu order. */
export const KIND_LABELS: Record<WorkNode['kind'], string> = {
  change: 'PRs',
  issue: 'Issues',
  plan: 'Plans',
  task: 'Tasks',
  branch: 'Branches'
}
const KIND_ORDER = Object.keys(KIND_LABELS) as WorkNode['kind'][]

/** The values present in the loaded graph, with counts, most common first. `now` names the sprints. */
export function filterOptions(nodes: WorkNode[], now: number): FilterOptions {
  const tally = () => new Map<string, number>()
  const t = {
    repos: tally(),
    kinds: tally(),
    categories: tally(),
    authors: tally(),
    assignees: tally(),
    reviewers: tally(),
    labels: tally(),
    sprints: tally()
  }
  const add = (m: Map<string, number>, v: string | undefined) => {
    if (v) m.set(v, (m.get(v) ?? 0) + 1)
  }
  for (const n of nodes) {
    add(t.repos, n.repo)
    add(t.kinds, n.kind)
    add(t.categories, n.category)
    add(t.authors, n.author)
    for (const a of new Set(n.assignees)) add(t.assignees, a)
    for (const r of new Set(n.reviewers.map((x) => x.login))) add(t.reviewers, r)
    for (const l of new Set(n.labels)) add(t.labels, l)
    add(t.sprints, n.sprint)
  }
  const current = sprintOf(now)
  const list = (m: Map<string, number>): FilterOption[] =>
    [...m.entries()]
      .map(([value, count]) => ({ value, label: value, count }))
      .sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
  return {
    repos: list(t.repos),
    // PRs and issues first, as the menu reads
    kinds: KIND_ORDER.filter((k) => t.kinds.has(k)).map((k) => ({
      value: k,
      label: KIND_LABELS[k],
      count: t.kinds.get(k)!
    })),
    categories: WORK_CATEGORIES.map((c) => ({
      value: c,
      label: CATEGORY_LABELS[c].short,
      count: t.categories.get(c) ?? 0
    })),
    authors: list(t.authors),
    assignees: list(t.assignees),
    reviewers: list(t.reviewers),
    labels: list(t.labels),
    sprints: [
      { value: CURRENT_SPRINT, label: 'This sprint', count: t.sprints.get(current) ?? 0 },
      ...[...t.sprints.keys()]
        .filter((s) => s !== current)
        .sort()
        .map((s) => ({ value: s, label: sprintLabel(s, now), count: t.sprints.get(s)! }))
    ]
  }
}

const OPTION_KEYS: OptionKey[] = [
  'repos',
  'kinds',
  'categories',
  'authors',
  'assignees',
  'reviewers',
  'labels',
  'sprints'
]

export interface FilterMenu {
  key: OptionKey
  label: string
}

/** The menus always shown (beside the text box and the category chips); the rest wait behind "More". */
export const PRIMARY_MENUS: FilterMenu[] = [
  { key: 'sprints', label: 'Sprint' },
  { key: 'repos', label: 'Repo' },
  { key: 'assignees', label: 'Assignee' }
]
export const MORE_MENUS: FilterMenu[] = [
  { key: 'kinds', label: 'Type' },
  { key: 'authors', label: 'Author' },
  { key: 'reviewers', label: 'Reviewer' },
  { key: 'labels', label: 'Label' }
]

/** How many filters behind "More" are set (shown on the chip): each picked value and each toggle counts one. */
export function moreActiveCount(f: ForgeFilters): number {
  let n = MORE_MENUS.reduce((n, m) => n + ((f[m.key] as string[] | undefined)?.length ?? 0), 0)
  for (const on of [
    f.requestedFromMe,
    f.orphans,
    f.agent,
    f.updatedWithinDays,
    f.showPaused,
    f.showClosed,
    f.showEmpty
  ])
    if (on) n++
  return n
}

/** The list filters a FilterBar sets (Sprint, Repo … Label, and the category chips). */
const BAR_LIST_KEYS: OptionKey[] = [
  'sprints',
  'repos',
  'kinds',
  'categories',
  'assignees',
  'authors',
  'reviewers',
  'labels'
]

/**
 * The phone Filters button's badge: everything the FilterBar sets away from
 * its default. Each picked list value counts one, and so does each toggle
 * (Requested from me, Not in a tree, Agent, Updated, the text filter,
 * Paused, Closed, Empty plans). Tree picks and status chips belong to
 * the Tree panel, not the sheet, and do not count.
 */
export function activeFilterCount(f: ForgeFilters): number {
  let n = 0
  for (const k of BAR_LIST_KEYS) n += (f[k] as string[] | undefined)?.length ?? 0
  n += f.concepts?.length ?? 0
  for (const on of [
    f.requestedFromMe,
    f.orphans,
    f.agent,
    f.updatedWithinDays,
    f.text?.trim(),
    f.showPaused,
    f.showClosed,
    f.showEmpty
  ])
    if (on) n++
  return n
}

/**
 * Options in an order that holds while the user picks: values already listed
 * keep their place, with the count of the latest load (0 when it has none),
 * new values follow in `next`'s order, and a selected value never seen is
 * added at 0. A pick changes the saved view, which the server applies to the
 * window it serves: ordering by the fresh counts re-sorted the menu under the
 * cursor on every click, and dropped every value the pick filtered out.
 */
export function stableOptions(
  prev: FilterOptions | undefined,
  next: FilterOptions,
  selected: ForgeFilters
): FilterOptions {
  const out = {} as FilterOptions
  for (const key of OPTION_KEYS) {
    const fresh = new Map(next[key].map((o) => [o.value, o]))
    const chosen = new Set((selected[key] as string[] | undefined) ?? [])
    const list: FilterOption[] = []
    const seen = new Set<string>()
    for (const o of prev?.[key] ?? []) {
      list.push(fresh.get(o.value) ?? { ...o, count: 0 })
      seen.add(o.value)
    }
    for (const o of next[key]) {
      if (seen.has(o.value)) continue
      list.push(o)
      seen.add(o.value)
    }
    for (const v of chosen) if (!seen.has(v)) list.push({ value: v, label: v, count: 0 })
    out[key] = list
  }
  return out
}

/** Stream focus: the members of these streams (with `related`, the items related to them too) and, with `neighbours`, their direct neighbours. */
export function streamFocus(
  streamIds: string | string[],
  nodes: WorkNode[],
  edges: WorkEdge[],
  neighbours = true,
  related = false
): Set<string> {
  const ids = new Set(typeof streamIds === 'string' ? [streamIds] : streamIds)
  const members = new Set(
    nodes
      .filter(
        (n) =>
          n.workstreams.some((w) => ids.has(w)) ||
          (n.taskId !== undefined && ids.has(n.taskId)) ||
          (related && (n.relatedStreams ?? []).some((w) => ids.has(w)))
      )
      .map((n) => n.id)
  )
  const out = new Set(members)
  if (!neighbours) return out
  const known = new Set(nodes.map((n) => n.id))
  for (const e of edges) {
    if (members.has(e.from) && known.has(e.to)) out.add(e.to)
    if (members.has(e.to) && known.has(e.from)) out.add(e.from)
  }
  return out
}
