// Colours and line styles — pure. Canvas cannot read CSS variables directly,
// so the renderer gets a resolved Palette (see readPalette in ForgeCanvas).

import type {
  AgentOverlay,
  ChecksState,
  EpicStatus,
  ReviewState,
  WorkCategory,
  WorkEdge,
  WorkNode
} from '@sovereign/core'

export interface Palette {
  bg: string
  raised: string
  border: string
  text: string
  muted: string
  accent: string
  past: string
}

export const DEFAULT_PALETTE: Palette = {
  bg: '#0f1115',
  raised: '#171a21',
  border: '#2a2f3a',
  text: '#e5e7eb',
  muted: '#8b93a1',
  accent: '#60a5fa',
  past: 'rgba(148,163,184,0.05)'
}

/** The coloured label of an epic's status: planned grey, active green, paused amber, archived muted. */
export const EPIC_STATUS_COLORS: Record<EpicStatus, { fg: string; bg: string }> = {
  planned: { fg: '#9ca3af', bg: 'rgba(156,163,175,0.15)' },
  active: { fg: '#22c55e', bg: 'rgba(34,197,94,0.15)' },
  paused: { fg: '#f59e0b', bg: 'rgba(245,158,11,0.15)' },
  archived: { fg: '#6b7280', bg: 'rgba(107,114,128,0.10)' }
}

export const EPIC_STATUS_LABELS: Record<EpicStatus, string> = {
  active: 'Active',
  planned: 'Planned',
  paused: 'Paused',
  archived: 'Archived'
}

/** A node's category badge: bug red, feature blue, design purple, future grey; text colours legible on dark and light. */
export const CATEGORY_COLORS: Record<WorkCategory, { fg: string; bg: string }> = {
  bug: { fg: '#f87171', bg: 'rgba(239,68,68,0.18)' },
  feature: { fg: '#60a5fa', bg: 'rgba(59,130,246,0.18)' },
  design: { fg: '#c084fc', bg: 'rgba(168,85,247,0.18)' },
  future: { fg: '#9ca3af', bg: 'rgba(156,163,175,0.18)' }
}

/** The badge text, and the longer name a tooltip, legend or select shows. */
export const CATEGORY_LABELS: Record<WorkCategory, { short: string; long: string }> = {
  feature: { short: 'feature', long: 'feature' },
  bug: { short: 'bug', long: 'bug' },
  design: { short: 'design', long: 'design' },
  future: { short: 'future', long: 'future (tech debt / enabling work)' }
}

export const CI_COLORS: Record<ChecksState, string | null> = {
  passing: '#22c55e',
  failing: '#ef4444',
  pending: '#f59e0b',
  none: null
}

export const REVIEW_COLORS: Record<ReviewState, string> = {
  approved: '#22c55e',
  changes_requested: '#ef4444',
  requested: '#60a5fa',
  commented: '#9ca3af',
  dismissed: '#6b7280'
}

/** One glyph per review state, where a label does not fit (canvas nodes, Kanban stack rows). */
export const REVIEW_GLYPHS: Record<ReviewState, string> = {
  approved: '✓',
  changes_requested: '±',
  requested: '◌',
  commented: '…',
  dismissed: '…'
}

/** The pulsing blue outline of a card agents work on: the one outline besides attention. */
export const AGENT_PULSE = '#3b82f6'

/** Agents work on it: its thread works or thinks, or subagents run. */
export const agentsWorking = (o: AgentOverlay | undefined): boolean =>
  !!o && (o.thread?.status === 'working' || o.thread?.status === 'thinking' || o.subagents.length > 0)

/** The frame behind a PR stack: a faint blue fill under a thin border. */
export const STACK_FRAME = { color: '#60a5fa', fillAlpha: 0.07, strokeAlpha: 0.45, pad: 10 }

/** A paired PR's badge. */
export const PAIRED_COLOR = '#f59e0b'

/** A goal card's border and the region headers' rule: teal, apart from every item card. */
export const GOAL_CARD = '#2dd4bf'

/** A prerequisite line (depends-on, or the base a change is stacked on): an arrow into what is needed. */
export const PREREQUISITE_EDGE = { color: '#94a3b8', width: 2 }

/** A prerequisite drawn right of what needs it: the line turns this red (shown, never enforced). */
export const CONFLICT_EDGE = { color: '#ef4444', width: 2.5 }

/** A card out of focus: grey, faded, slightly blurred. */
export const DIMMED = { color: '#6b7280', alpha: 0.3, blur: 1 }

/** The milestone regions' tints, alternating left to right. */
export const REGION_TINTS = ['rgba(168,85,247,0.06)', 'rgba(45,212,191,0.05)']

export function initials(login: string): string {
  const parts = login.split(/[-_.\s]+/).filter(Boolean)
  const s = parts.length > 1 ? parts[0][0] + parts[1][0] : login.slice(0, 2)
  return s.toUpperCase()
}

/** A review summary for the badge: the strongest state any reviewer holds. */
export function reviewSummary(n: WorkNode): ReviewState | null {
  const order: ReviewState[] = ['changes_requested', 'approved', 'requested', 'commented']
  for (const s of order) if (n.reviewers.some((r) => r.state === s)) return s
  return null
}

export const EDGE_LABELS: Record<WorkEdge['kind'], string> = {
  base: 'Stacked on',
  'merged-into': 'Merged into',
  closes: 'Closes',
  references: 'References',
  paired: 'Paired with',
  plans: 'Plans',
  subtask: 'Subtask',
  related: 'Related (rethink)',
  'depends-on': 'Depends on'
}

/** Reverse-direction labels, for the card's "linked nodes" list. */
export const EDGE_LABELS_IN: Record<WorkEdge['kind'], string> = {
  base: 'Stacked under it',
  'merged-into': 'Merged from',
  closes: 'Closed by',
  references: 'Referenced by',
  paired: 'Paired with',
  plans: 'Planned in',
  subtask: 'Parent',
  related: 'Related (rethink)',
  'depends-on': 'Needed by'
}
