// Canvas focus — pure. A stream or goal focus, a concept focus and the text search dim the
// cards outside them and never move one; the other filters (state, kind, category, …) hide.

import type { ForgeFilters, WorkNode } from '@sovereign/core'
import { intersectFocus } from './concept-model.js'
import { panelVisibility } from './epics-model.js'
import { applyFilters, matchesFilters, type FilterContext } from './filters.js'

/** The nodes the search text matches, or null without a search. */
export function textFocus(f: ForgeFilters, nodes: WorkNode[], ctx: FilterContext): Set<string> | null {
  if (!f.text?.trim()) return null
  return new Set(nodes.filter((n) => matchesFilters(n, { text: f.text }, ctx)).map((n) => n.id))
}

export interface CanvasVisibility {
  /** Drawn at all: what the hiding filters leave. */
  visible: Set<string>
  /** Drawn faded, grey and unclickable. */
  dimmed: Set<string>
  /** The focus, or null when nothing narrows it (then every visible card is in focus). */
  focus: Set<string> | null
}

/**
 * What the canvas draws and which of it fades. `picked` is the panel's stream and concept focus
 * (`epicFocus` ∩ `conceptFocus`); the search text narrows it further.
 */
export function canvasVisibility(
  nodes: WorkNode[],
  f: ForgeFilters,
  ctx: FilterContext,
  picked: Set<string> | null
): CanvasVisibility {
  const hidden = applyFilters(nodes, { ...f, text: undefined }, ctx)
  const focus = intersectFocus(picked, textFocus(f, nodes, ctx))
  return { ...panelVisibility(hidden, focus, true), focus }
}
