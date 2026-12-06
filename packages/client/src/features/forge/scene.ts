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
