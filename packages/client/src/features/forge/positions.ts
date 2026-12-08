// Cards the user places — pure: moving a selection inside its regions, box selection, and the
// stored places a re-layout clears. A stored place is region-local x and world y (`CanvasPosition`).

import type { CanvasPosition } from '@sovereign/core'
import { rectsOverlap, type Layout, type PlacedNode, type Rect, type Region } from './layout.js'

/** A card's top-left kept inside its region, never above the top row. */
export function clampToRegion(p: Rect, region: Pick<Region, 'x0' | 'x1'>): { x: number; y: number } {
  return { x: Math.max(region.x0, Math.min(p.x, region.x1 - p.w)), y: Math.max(0, p.y) }
}

/** Whether the user can drag the card: an open item or a tree card in a region (the past keeps its time). */
export const movable = (p: PlacedNode | undefined): p is PlacedNode & { region: string } => p?.region !== undefined

/**
 * Move cards by (dx, dy) from where the drag started, each kept inside its region; returns the
 * places to store. `from` holds each card's world top-left at the start.
 */
export function moveCards(
  layout: Layout,
  from: Map<string, { x: number; y: number }>,
  dx: number,
  dy: number
): CanvasPosition[] {
  const out: CanvasPosition[] = []
  for (const [id, start] of from) {
    const p = layout.nodes.get(id)
    const region = movable(p) ? layout.regions.find((r) => r.id === p.region) : undefined
    if (!p || !region) continue
    const at = clampToRegion({ ...p, x: start.x + dx, y: start.y + dy }, region)
    out.push({ id, region: region.id, x: Math.round(at.x - region.x0), y: Math.round(at.y) })
  }
  return out
}

/** Put stored places on the placed cards (a drag in flight); returns the moved cards. */
export function applyPositions(layout: Layout, positions: CanvasPosition[]): PlacedNode[] {
  const moved: PlacedNode[] = []
  for (const pos of positions) {
    const p = layout.nodes.get(pos.id)
    const region = layout.regions.find((r) => r.id === pos.region)
    if (!p || !region) continue
    p.x = region.x0 + pos.x
    p.y = pos.y
    moved.push(p)
  }
  return moved
}

/** The movable cards a world rectangle touches, among those `pick` takes. */
export function cardsInBox(layout: Layout, box: Rect, pick: (id: string) => boolean): string[] {
  const out: string[] = []
  for (const p of layout.nodes.values()) if (movable(p) && pick(p.id) && rectsOverlap(p, box)) out.push(p.id)
  return out.sort()
}

/** Merge saved places into the stored list: a card's newest place wins. */
export function mergePositions(stored: CanvasPosition[], saved: CanvasPosition[]): CanvasPosition[] {
  const ids = new Set(saved.map((p) => p.id))
  return [...stored.filter((p) => !ids.has(p.id)), ...saved]
}
