// Scene — pure glue between layout, filters and level of detail: which ids
// draw, which fade, which sit in a band, and the hit index over all of it.

import type { WorkNode } from '@sovereign/core'
import { createHitIndex, type HitIndex, type HitRect } from './hit-index.js'
import type { Layout } from './layout.js'
import { collapsePast, type Collapsed } from './lod.js'

export interface Scene {
  layout: Layout
  nodesById: Map<string, WorkNode>
  /** Drawn at all (filters, focus). */
  visible: Set<string>
  /** Drawn faded. */
  dimmed: Set<string>
  collapsed: Collapsed
  hit: HitIndex
}

export const bandHitId = (i: number): string => `band:${i}`
export const bandIndexOf = (hitId: string): number | null => (hitId.startsWith('band:') ? Number(hitId.slice(5)) : null)

export function buildScene(
  layout: Layout,
  nodesById: Map<string, WorkNode>,
  visible: Set<string>,
  dimmed: Set<string>,
  scale: number,
  /** Streams drawn only as context (an ancestor of what the tree shows): their cards fade. */
  contextStreams: Set<string> = new Set()
): Scene {
  // Tree cards always show. With nothing faded each is lit (but for context ancestors); with a
  // focus, a card is lit only when an item in focus feeds it, directly or through a sub-card.
  if (layout.tree.cards.size) {
    const lit = new Set<string>()
    if (dimmed.size) {
      const parent = new Map(layout.tree.links.map((l) => [l.from, l.to]))
      for (const p of layout.nodes.values()) {
        if (!p.card || !visible.has(p.id) || dimmed.has(p.id)) continue
        for (let c: string | undefined = p.card; c !== undefined && !lit.has(c); c = parent.get(c)) lit.add(c)
      }
    }
    visible = new Set(visible)
    dimmed = new Set(dimmed)
    for (const [id, s] of layout.tree.cards) {
      visible.add(id)
      if (contextStreams.has(s.id) || (dimmed.size && !lit.has(id))) dimmed.add(id)
      else dimmed.delete(id)
    }
  }
  const collapsed = collapsePast(layout, nodesById, scale, (id) => visible.has(id))
  const rects: HitRect[] = []
  // Bands under nodes: a node hit wins over its band.
  collapsed.bands.forEach((b, i) => rects.push({ id: bandHitId(i), x: b.x, y: b.y, w: b.w, h: b.h }))
  const ids = [...layout.nodes.keys()].sort()
  for (const id of ids) {
    if (!visible.has(id) || collapsed.bandOf.has(id)) continue
    const p = layout.nodes.get(id)!
    rects.push({ id, x: p.x, y: p.y, w: p.w, h: p.h })
  }
  return { layout, nodesById, visible, dimmed, collapsed, hit: createHitIndex(rects) }
}

/** Where an edge end attaches: the node, or the band it collapsed into; null if hidden. */
export function anchorOf(scene: Scene, id: string): { x: number; y: number; w: number; h: number } | null {
  if (!scene.visible.has(id)) return null
  const b = scene.collapsed.bandOf.get(id)
  if (b !== undefined) return scene.collapsed.bands[b]
  return scene.layout.nodes.get(id) ?? null
}

/** A card drawn and in focus: the cards the ruler counts, Fit frames and the user can pick. */
export const isLit = (scene: Scene, id: string): boolean => scene.visible.has(id) && !scene.dimmed.has(id)

/** The card under a world point that takes clicks: a faded card takes none (a click there pans). */
export const hitAt = (scene: Scene, x: number, y: number): string | null =>
  scene.hit.at(x, y, (id) => !scene.dimmed.has(id))

export interface Bounds {
  minX: number
  maxX: number
  minY: number
  maxY: number
}

/**
 * What Fit and the opening view frame: the open work. The lit cards right of NOW (items and tree
 * cards, a past card never) and the whole width of each region holding one, so its band and header
 * show. The past stays reachable by panning and History. With no lit card in a region: the lit
 * cards (the past's bands included), else every drawn card, else the whole layout.
 */
export function focusBounds(s: Scene): Bounds {
  const box = (pick: (id: string) => boolean, regions: boolean, bands: boolean): Bounds | null => {
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    const add = (x0: number, x1: number, y0: number, y1: number): void => {
      minX = Math.min(minX, x0)
      maxX = Math.max(maxX, x1)
      minY = Math.min(minY, y0)
      maxY = Math.max(maxY, y1)
    }
    const held = new Set<string>()
    for (const id of s.visible) {
      if (s.collapsed.bandOf.has(id) || !pick(id)) continue
      const p = s.layout.nodes.get(id)
      if (!p) continue
      add(p.x, p.x + p.w, p.y, p.y + p.h)
      if (p.region !== undefined) held.add(p.region)
    }
    if (!Number.isFinite(minX)) return null
    if (regions) for (const r of s.layout.regions) if (held.has(r.id)) add(r.x0, r.x1, minY, maxY)
    if (bands) for (const b of s.collapsed.bands) add(b.x, b.x + b.w, b.y, b.y + b.h)
    return { minX, maxX, minY, maxY }
  }
  const inRegion = (id: string): boolean => s.layout.nodes.get(id)?.region !== undefined
  return (
    box((id) => isLit(s, id) && inRegion(id), true, false) ??
    box((id) => isLit(s, id), false, !s.dimmed.size) ??
    box(() => true, false, true) ??
    s.layout.bounds
  )
}
