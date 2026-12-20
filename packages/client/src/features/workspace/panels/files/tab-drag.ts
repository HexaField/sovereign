// Where a dragged file tab lands, and what the keyboard does to a tab's place. Plain functions, so they run
// (and are tested) outside a component. A move is "put `path` just before `before`", `before` null for the end:
// the same shape `withMoved` in open-files.ts takes.

/** Pixels the pointer must travel before a press on a tab becomes a drag (below it, it is a click). */
export const DRAG_THRESHOLD = 5

/** Milliseconds a finger rests on a tab before it can drag: until then a sideways swipe scrolls the strip. */
export const TOUCH_HOLD_MS = 350

export interface TabBox {
  path: string
  left: number
  right: number
}

/** Whether a pointer that went down at (`x0`, `y0`) and is now at (`x`, `y`) has travelled far enough to count as moving. */
export function movedPast(x0: number, y0: number, x: number, y: number): boolean {
  return Math.hypot(x - x0, y - y0) >= DRAG_THRESHOLD
}

/**
 * What releasing a press on a tab does. A finger that rested for the hold time and let go without moving past the
 * drag threshold copies the path (the hold that would have started a drag was a long press); a press that moved
 * past it was a drag; anything else is a click.
 */
export function releaseAction(press: { touch: boolean; held: boolean; dragging: boolean }): 'drag' | 'copy' | 'click' {
  if (press.dragging) return 'drag'
  return press.touch && press.held ? 'copy' : 'click'
}

/** The tab a dragged tab would go before when dropped with the pointer at `x`: the first other tab whose middle is right of `x`. */
export function dropBefore(boxes: TabBox[], dragged: string, x: number): string | null {
  for (const box of boxes) {
    if (box.path !== dragged && x < (box.left + box.right) / 2) return box.path
  }
  return null
}

/** Whether dropping `path` before `before` changes the order of `paths`. */
export function movesTab(paths: string[], path: string, before: string | null): boolean {
  const from = paths.indexOf(path)
  if (from < 0 || path === before) return false
  const to = before === null ? paths.length : paths.indexOf(before)
  return to >= 0 && to !== from && to !== from + 1
}

/**
 * Alt+Shift+Left / Right on a tab moves it one place. The move to make, or undefined when the key is not
 * that, or the tab is already at that end.
 */
export function keyMove(
  paths: string[],
  path: string,
  e: { key: string; altKey: boolean; shiftKey: boolean }
): { before: string | null } | undefined {
  if (!e.altKey || !e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return undefined
  const i = paths.indexOf(path)
  if (i < 0) return undefined
  if (e.key === 'ArrowLeft') return i === 0 ? undefined : { before: paths[i - 1]! }
  return i === paths.length - 1 ? undefined : { before: paths[i + 2] ?? null }
}
