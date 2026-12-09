// A drag that starts on a divider or an edge tab, for every resizable split.

/** Pointer travel before a press counts as a drag rather than a click. */
const DRAG_SLOP_PX = 4

export interface DragOptions {
  axis: 'x' | 'y'
  /**
   * The element that holds the pointer for the drag, so it keeps its events over anything in the panes, an iframe
   * included. It must outlive the drag: an edge tab goes away during its own drag.
   */
  capture: HTMLElement
  /** Each move past the slop. */
  move: (e: PointerEvent) => void
  /** The pointer came up, after a drag or a click. Not called for a cancelled pointer. */
  drop: () => void
  /** The drag is over, however it ended. */
  end: () => void
}

/** Follow the pointer of the press `down`. Returns what ends the drag early (an unmount). */
export function trackDrag(down: PointerEvent, options: DragOptions): () => void {
  const horizontal = options.axis === 'x'
  const along = (e: PointerEvent) => (horizontal ? e.clientX : e.clientY)
  let dragged = false
  // No text selection, and an open on-screen keyboard stays open.
  down.preventDefault()

  const move = (e: PointerEvent) => {
    if (e.pointerId !== down.pointerId) return
    if (!dragged) {
      if (Math.abs(along(e) - along(down)) < DRAG_SLOP_PX) return
      dragged = true
      options.capture.setPointerCapture(e.pointerId)
      document.body.style.userSelect = 'none'
      document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize'
    }
    options.move(e)
  }
  const up = (e: PointerEvent) => {
    if (e.pointerId !== down.pointerId) return
    if (e.type === 'pointerup') options.drop()
    release()
  }
  const release = () => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', up)
    document.body.style.userSelect = ''
    document.body.style.cursor = ''
    options.end()
  }

  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', up)
  return release
}
