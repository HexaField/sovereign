// Canvas focus — pure. A stream or goal focus, a concept focus and the text search dim the
// cards outside them and never move one; the other filters (state, kind, category, …) hide.

import type { ForgeFilters, WorkEdge, WorkNode, WorkStream } from '@sovereign/core'
import { conceptKey } from '@sovereign/core/forge'
import { epicFocus, panelVisibility } from './epics-model.js'
import { applyFilters, matchesFilters, type FilterContext } from './filters.js'

/** The nodes placed under one of the picked concept pages, or null with none picked. */
export function conceptFocus(f: ForgeFilters, nodes: WorkNode[]): Set<string> | null {
  if (!f.concepts?.length) return null
  const keys = new Set(f.concepts)
  return new Set(
    nodes.filter((n) => n.concept && 'repo' in n.concept && keys.has(conceptKey(n.concept))).map((n) => n.id)
  )
}

/** The nodes the search text matches, or null without a search. */
export function textFocus(f: ForgeFilters, nodes: WorkNode[], ctx: FilterContext): Set<string> | null {
  if (!f.text?.trim()) return null
  return new Set(nodes.filter((n) => matchesFilters(n, { text: f.text }, ctx)).map((n) => n.id))
}

/** Every focus that applies, intersected; null when none does. */
export function intersectFocus(...sets: Array<Set<string> | null>): Set<string> | null {
  const on = sets.filter((s): s is Set<string> => s !== null)
  if (!on.length) return null
  const [first, ...rest] = on.sort((a, b) => a.size - b.size)
  return new Set([...first].filter((id) => rest.every((s) => s.has(id))))
}

export interface CanvasVisibility {
  /** Drawn at all: what the hiding filters leave. */
  visible: Set<string>
  /** Drawn faded, grey and unclickable. */
  dimmed: Set<string>
  /** The focus, or null when nothing narrows it (then every visible card is in focus). */
  focus: Set<string> | null
}

/** What the canvas draws and which of it fades. */
export function canvasVisibility(
  nodes: WorkNode[],
  edges: WorkEdge[],
  streams: WorkStream[],
  f: ForgeFilters,
  ctx: FilterContext
): CanvasVisibility {
  const hidden = applyFilters(nodes, { ...f, text: undefined }, ctx)
  const focus = intersectFocus(epicFocus(f, streams, nodes, edges), conceptFocus(f, nodes), textFocus(f, nodes, ctx))
  return { ...panelVisibility(hidden, focus, true), focus }
}
