// The canvas legend — pure: exactly what the canvas draws, from the same constants the renderer
// draws with, so the key cannot drift from the canvas.

import { ATTENTION, STATE_COLORS, STATE_WORDS } from './state-words.js'
import { AGENT_PULSE, CONFLICT_EDGE, DIMMED, GOAL_CARD, PREREQUISITE_EDGE, REGION_TINTS } from './style.js'

export interface KeyEntry {
  group: 'States' | 'Outlines' | 'Lines' | 'Regions'
  label: string
  color: string
  look: 'fill' | 'outline' | 'line' | 'band' | 'faded'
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

/** The words a canvas card can show: the canvas knows no decisions, so never "Decision open". */
export const CANVAS_STATES = STATE_WORDS.filter((w) => w !== 'Decision open')

export const KEY_ENTRIES: KeyEntry[] = [
  ...CANVAS_STATES.map(
    (w): KeyEntry => ({
      group: 'States',
      label: w === 'Not started' ? 'Not started (planned: title in italics)' : w,
      color: STATE_COLORS[w],
      look: 'fill'
    })
  ),
  { group: 'Outlines', label: ATTENTION.label, color: ATTENTION.color, look: 'outline' },
  { group: 'Outlines', label: 'Agents working on it (pulses)', color: AGENT_PULSE, look: 'outline' },
  { group: 'Outlines', label: 'Goal card: its progress in the region', color: GOAL_CARD, look: 'outline' },
  { group: 'Outlines', label: 'Out of focus (no clicks)', color: DIMMED.color, look: 'faded' },
  {
    group: 'Lines',
    label: 'Prerequisite (depends on, or stacked on): arrow to what it needs',
    color: PREREQUISITE_EDGE.color,
    look: 'line'
  },
  { group: 'Lines', label: 'Before a prerequisite (move it right)', color: CONFLICT_EDGE.color, look: 'line' },
  { group: 'Regions', label: 'Left of NOW: the past, by close date', color: 'rgba(148,163,184,0.25)', look: 'band' },
  {
    group: 'Regions',
    label: 'Right of NOW: one band per milestone, in order, then Not scheduled',
    color: keyTint(REGION_TINTS[0]),
    colors: REGION_TINTS.map(keyTint),
    look: 'band'
  }
]
