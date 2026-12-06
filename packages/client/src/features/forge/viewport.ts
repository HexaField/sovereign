// Viewport math — pure. screen = world × scale + (tx, ty).

export interface Viewport {
  tx: number
  ty: number
  scale: number
}

export const MIN_SCALE = 0.04
export const MAX_SCALE = 2.5

export const clampScale = (s: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s))

export function worldToScreen(vp: Viewport, x: number, y: number): { x: number; y: number } {
  return { x: x * vp.scale + vp.tx, y: y * vp.scale + vp.ty }
}

export function screenToWorld(vp: Viewport, x: number, y: number): { x: number; y: number } {
  return { x: (x - vp.tx) / vp.scale, y: (y - vp.ty) / vp.scale }
}

/** A world rectangle on screen, rounded to whole CSS pixels: "x,y,w,h" (the canvas's data-selected-rect). */
export function screenRectText(vp: Viewport, r: { x: number; y: number; w: number; h: number }): string {
  const a = worldToScreen(vp, r.x, r.y)
  return [a.x, a.y, r.w * vp.scale, r.h * vp.scale].map((v) => Math.round(v)).join(',')
}

export function pan(vp: Viewport, dx: number, dy: number): Viewport {
  return { ...vp, tx: vp.tx + dx, ty: vp.ty + dy }
}

/** Zoom by `factor` keeping the world point under (sx, sy) fixed. */
export function zoomAt(vp: Viewport, sx: number, sy: number, factor: number): Viewport {
  const scale = clampScale(vp.scale * factor)
  const w = screenToWorld(vp, sx, sy)
  return { scale, tx: sx - w.x * scale, ty: sy - w.y * scale }
}

/** Wheel delta → zoom factor; proportional so trackpads stay gentle. */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY
  return Math.exp(-Math.max(-300, Math.min(300, px)) * 0.0015)
}

export interface Point {
  x: number
  y: number
}

export const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
export const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y)

/**
 * One step of a two-finger pinch: zoom by the ratio of the finger distances
 * about the old midpoint, then pan by how far the midpoint moved. The world
 * point under the fingers' midpoint stays under it (until the scale clamps).
 */
export function pinchViewport(vp: Viewport, prev: [Point, Point], next: [Point, Point]): Viewport {
  const d0 = distance(prev[0], prev[1])
  const d1 = distance(next[0], next[1])
  const m0 = midpoint(prev[0], prev[1])
  const m1 = midpoint(next[0], next[1])
  const factor = d0 > 0 && d1 > 0 ? d1 / d0 : 1
  return pan(zoomAt(vp, m0.x, m0.y, factor), m1.x - m0.x, m1.y - m0.y)
}

export function visibleWorld(
  vp: Viewport,
  width: number,
  height: number
): { x: number; y: number; w: number; h: number } {
  const a = screenToWorld(vp, 0, 0)
  return { x: a.x, y: a.y, w: width / vp.scale, h: height / vp.scale }
}

/** Fit a world rectangle into the screen with `pad` pixels of margin. */
export function fitRect(
  r: { minX: number; maxX: number; minY: number; maxY: number },
  width: number,
  height: number,
  pad = 40
): Viewport {
  const w = Math.max(1, r.maxX - r.minX)
  const h = Math.max(1, r.maxY - r.minY)
  const scale = clampScale(Math.min((width - 2 * pad) / w, (height - 2 * pad) / h))
  return {
    scale,
    tx: (width - w * scale) / 2 - r.minX * scale,
    ty: (height - h * scale) / 2 - r.minY * scale
  }
}

/**
 * Fit and the opening view: the rectangle as large as fits below a `top` band of screen (the
 * region headers), centred across and held to the top, never past `maxScale` (a single card or a
 * short stack should not blow up past full detail).
 */
export function fitView(
  r: { minX: number; maxX: number; minY: number; maxY: number },
  width: number,
  height: number,
  top = 0,
  pad = 16,
  maxScale = 1
): Viewport {
  const w = Math.max(1, r.maxX - r.minX)
  const h = Math.max(1, r.maxY - r.minY)
  const scale = clampScale(Math.min(maxScale, (width - 2 * pad) / w, (height - top - 2 * pad) / h))
  return { scale, tx: (width - w * scale) / 2 - r.minX * scale, ty: top + pad - r.minY * scale }
}
