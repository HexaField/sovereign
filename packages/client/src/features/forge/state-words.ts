// State words — pure. The one vocabulary of node states: a plain word for where a node stands, derived from
// what it already carries, its colour (the canvas card's stripe and icon, the Kanban card's bar, the Key),
// the one attention mark (what needs the user), and the roll-up of a stream's items. The canvas, the
// Outline, the Kanban, the node card and the Key all name states through this module.

import type { WorkNode } from '@sovereign/core'
import { leafState } from '@sovereign/core/forge'

export type StateWord =
  | 'Not started'
  | 'In progress'
  | 'Draft'
  | 'In review'
  | 'Approved'
  | 'Paused'
  | 'Decision open'
  | 'Done'
  | 'Closed'

/** Every state word, in the order of progress (the Key lists them so). */
export const STATE_WORDS: readonly StateWord[] = [
  'Not started',
  'In progress',
  'Draft',
  'In review',
  'Approved',
  'Paused',
  'Decision open',
  'Done',
  'Closed'
]

/** Each state's colour. */
export const STATE_COLORS: Record<StateWord, string> = {
  'Not started': '#d1d5db',
  'In progress': '#3b82f6',
  Draft: '#9ca3af',
  'In review': '#22c55e',
  Approved: '#06b6d4',
  Paused: '#eab308',
  'Decision open': '#f97316',
  Done: '#a855f7',
  Closed: '#6b7280'
}

export interface NodeState {
  word: StateWord
  /** The node's checks fail: shown after the word as "CI red". */
  ciRed: boolean
}

/** The colour of a node's state. */
export const stateColor = (n: WorkNode, decisionOpen = false): string => STATE_COLORS[nodeState(n, decisionOpen).word]

/** The one attention outline: what needs the user. Its colour and what it means. */
export const ATTENTION = { color: '#ef4444', label: 'Needs you: CI failed or changes requested' }

/** Open work whose CI failed or whose reviewer asked for changes: it needs the user. */
export const needsAttention = (n: WorkNode): boolean =>
  leafState(n) === 'open' && (n.ci === 'failing' || n.reviewers.some((r) => r.state === 'changes_requested'))

/** Where a node stands. `decisionOpen`: an open decision names this node. */
export function nodeState(n: WorkNode, decisionOpen = false): NodeState {
  const ciRed = n.ci === 'failing' && leafState(n) === 'open'
  const word = ((): StateWord => {
    const leaf = leafState(n)
    if (leaf === 'done') return 'Done'
    if (leaf === 'cancelled') return 'Closed'
    if (n.state === 'done' || n.state === 'merged') return 'Done'
    if (n.state === 'cancelled' || n.state === 'closed') return 'Closed'
    if (decisionOpen) return 'Decision open'
    if (n.paused || n.state === 'paused') return 'Paused'
    if (n.kind === 'change') {
      if (n.state === 'draft') return 'Draft'
      const changes = n.reviewers.some((r) => r.state === 'changes_requested')
      return !changes && n.reviewers.some((r) => r.state === 'approved') ? 'Approved' : 'In review'
    }
    if (n.kind === 'branch' || n.state === 'in_progress') return 'In progress'
    return 'Not started'
  })()
  return { word, ciRed }
}

/** "In review, CI red". */
export const stateText = (s: NodeState): string => (s.ciRed ? `${s.word}, CI red` : s.word)

/** Words that mean work has begun. */
const STARTED: ReadonlySet<StateWord> = new Set(['Done', 'In progress', 'In review', 'Approved', 'Draft'])

export interface StreamState {
  word: 'Done' | 'In progress' | 'Not started'
  done: number
  total: number
}

/**
 * A stream's state from its items (every leaf of its subtree): Done when every item is done, In progress when
 * any item started, else Not started. Cancelled items count for nothing.
 */
export function streamState(items: WorkNode[], decisionOpen: (id: string) => boolean = () => false): StreamState {
  const live = items.filter((n) => leafState(n) !== undefined && leafState(n) !== 'cancelled')
  const done = live.filter((n) => leafState(n) === 'done').length
  const total = live.length
  if (total > 0 && done === total) return { word: 'Done', done, total }
  const started = live.some((n) => STARTED.has(nodeState(n, decisionOpen(n.id)).word))
  return { word: started ? 'In progress' : 'Not started', done, total }
}
