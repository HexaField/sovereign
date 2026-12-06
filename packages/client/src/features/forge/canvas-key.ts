// The canvas legend — pure: what each colour, outline and line means, from the same constants
// the renderer draws with, so the key cannot drift from the canvas.

import type { WorkNodeState } from '@sovereign/core'
import {
  CHANGES_REQUESTED_RING,
  CONFLICT_EDGE,
  DIMMED,
  edgeStyle,
  MEMBER_LINK,
  NEEDED_SOONER,
  OUTSIDE_CARD,
  REGION_TINTS,
  RELATED_CARD,
  RING_COLORS,
  STATE_COLORS,
  TREE_LINK
} from './style.js'

export interface KeyEntry {
  group: 'States' | 'Outlines' | 'Lines' | 'Regions'
  label: string
  color: string
  look: 'fill' | 'outline' | 'line' | 'band' | 'corner' | 'faded'
  dash?: boolean
  /** A band swatch of several tints side by side (the milestone bands alternate). */
  colors?: string[]
}

/** A region tint strong enough to read as a small swatch. */
export const keyTint = (tint: string): string => tint.replace(/[\d.]+\)$/, '0.3)')

/** A band swatch's CSS background: its tint, or its tints side by side split by a thin gap, as on the canvas. */
export function bandFill(e: Pick<KeyEntry, 'color' | 'colors'>): string {
  const c = e.colors ?? []
  if (c.length < 2) return e.color
  const step = 100 / c.length
  const stops: string[] = []
  c.forEach((col, i) => {
    if (i) stops.push(`transparent ${i * step - 6}% ${i * step + 6}%`)
    stops.push(`${col} ${i ? i * step + 6 : 0}% ${i < c.length - 1 ? (i + 1) * step - 6 : 100}%`)
  })
  return `linear-gradient(90deg, ${stops.join(', ')})`
}

const STATE_LABELS: Record<WorkNodeState, string> = {
  open: 'Open',
  in_progress: 'In progress',
  draft: 'Draft',
  paused: 'Paused',
  planned: 'Planned (title in italics)',
  merged: 'Merged',
  done: 'Done',
  closed: 'Closed',
  cancelled: 'Cancelled'
}

export const KEY_ENTRIES: KeyEntry[] = [
  ...(Object.keys(STATE_LABELS) as WorkNodeState[]).map(
    (s): KeyEntry => ({ group: 'States', label: STATE_LABELS[s], color: STATE_COLORS[s], look: 'fill' })
  ),
  { group: 'Outlines', label: 'Agents working on it (pulses)', color: RING_COLORS.agent, look: 'outline' },
  { group: 'Outlines', label: 'CI failed', color: RING_COLORS['ci-failed'], look: 'outline' },
  { group: 'Outlines', label: 'CI running', color: RING_COLORS['ci-running'], look: 'outline' },
  { group: 'Outlines', label: 'Reviewed', color: RING_COLORS.reviewed, look: 'outline' },
  { group: 'Outlines', label: 'Changes requested', color: CHANGES_REQUESTED_RING.color, look: 'outline', dash: true },
  {
    group: 'Outlines',
    label: 'Related to the stream, not in it',
    color: RELATED_CARD.color,
    look: 'outline',
    dash: true
  },
  { group: 'Outlines', label: 'Placed outside its milestone', color: OUTSIDE_CARD.color, look: 'outline', dash: true },
  { group: 'Outlines', label: 'Goal or stream card', color: TREE_LINK.color, look: 'outline' },
  { group: 'Outlines', label: 'Needed sooner than its milestone', color: NEEDED_SOONER, look: 'corner' },
  { group: 'Outlines', label: 'Out of focus (no clicks)', color: DIMMED.color, look: 'faded' },
  {
    group: 'Lines',
    label: 'Depends on (arrow to what it needs)',
    color: edgeStyle({ kind: 'depends-on' }, undefined).color,
    look: 'line'
  },
  { group: 'Lines', label: 'Before a prerequisite (move it right)', color: CONFLICT_EDGE.color, look: 'line' },
  { group: 'Lines', label: 'Stacked on (base)', color: edgeStyle({ kind: 'base' }, undefined).color, look: 'line' },
  { group: 'Lines', label: 'Child card to parent card', color: TREE_LINK.color, look: 'line' },
  { group: 'Lines', label: 'Item to its stream card', color: MEMBER_LINK.color, look: 'line' },
  { group: 'Regions', label: 'Left of NOW: the past, by close date', color: 'rgba(148,163,184,0.25)', look: 'band' },
  {
    group: 'Regions',
    label: 'Right of NOW: one band per milestone, in order, tints alternating',
    color: keyTint(REGION_TINTS[0]),
    colors: REGION_TINTS.map(keyTint),
    look: 'band'
  }
]
