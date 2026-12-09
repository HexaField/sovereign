// What draws the Graph diff's resizable panels: the remembered widths, the drag of a divider or an edge tab, the
// divider and the tab. The rules are in panels.ts.

import { createSignal, onCleanup, onMount, type Component } from 'solid-js'
import { trackDrag } from '../../workspace/drag.js'
import { DIVIDER_PX, parsePanels, type Panels } from './panels.js'

const KEY = 'sovereign:forge:review-panels'

const load = (): Panels => {
  try {
    return parsePanels(localStorage.getItem(KEY))
  } catch {
    return parsePanels(null)
  }
}

export function createPanels() {
  const [saved, setSaved] = createSignal(load())
  // While a drag is under way, where it would rest if released now.
  const [preview, setPreview] = createSignal<Panels | null>(null)
  const panels = (): Panels => preview() ?? saved()

  const commit = (next: Panels): void => {
    setSaved(next)
    setPreview(null)
    try {
      localStorage.setItem(KEY, JSON.stringify(next))
    } catch {
      /* private mode: the widths last as long as the card */
    }
  }

  /** `release` ends the drag under way; undefined when there is none. */
  let release: (() => void) | undefined
  /** Whether the last press became a drag. */
  let dragged = false
  onCleanup(() => release?.())

  /** `rest`: where the panels go with the pointer at this event. */
  const drag = (down: PointerEvent, capture: HTMLElement, rest: (from: Panels, e: PointerEvent) => Panels): void => {
    if (down.button !== 0 || release) return
    dragged = false
    release = trackDrag(down, {
      axis: 'x',
      capture,
      move: (e) => {
        dragged = true
        setPreview(rest(saved(), e))
      },
      drop: () => {
        const next = preview()
        if (next) commit(next)
      },
      end: () => {
        setPreview(null)
        release = undefined
      }
    })
  }

  return {
    panels,
    /** The panels as they rest, without the drag under way: what keeps a handle on the page until release. */
    saved,
    dragging: () => preview() !== null,
    drag,
    set: (patch: Partial<Panels>): void => commit({ ...saved(), ...patch }),
    /** A click on an edge tab. The click that ends a drag does nothing; a keyboard one (detail 0) never ends one. */
    press: (e: MouseEvent, patch: Partial<Panels>): void => {
      if (e.detail > 0 && dragged) return
      commit({ ...saved(), ...patch })
    }
  }
}

/** The width of an element, followed. 0 while unmeasured. */
export function createWidth(element: () => HTMLElement): () => number {
  const [width, setWidth] = createSignal(0)
  onMount(() => {
    if (typeof ResizeObserver === 'undefined') return
    const el = element()
    const measure = () => setWidth(Math.max(0, el.clientWidth - DIVIDER_PX))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    onCleanup(() => observer.disconnect())
  })
  return width
}

export const Divider: Component<{
  name: 'steps' | 'diff'
  label: string
  active: boolean
  onPointerDown: (e: PointerEvent) => void
}> = (props) => (
  <div
    role="separator"
    aria-orientation="vertical"
    aria-label={props.label}
    class="gx-divider"
    classList={{ 'gx-divider-active': props.active }}
    style={{ 'flex-basis': `${DIVIDER_PX}px` }}
    onPointerDown={(e) => props.onPointerDown(e)}
    data-testid={`graph-diff-divider-${props.name}`}
  />
)

/** The tab a shut panel leaves at its edge: click or drag to bring the panel back. */
export const EdgeTab: Component<{
  name: 'steps' | 'graph' | 'diff'
  side: 'left' | 'right'
  label: string
  onPointerDown: (e: PointerEvent) => void
  onClick: (e: MouseEvent) => void
}> = (props) => (
  <button
    class={`gx-tab gx-tab-${props.side} gx-tab-${props.name}`}
    title={props.label}
    aria-label={props.label}
    onPointerDown={(e) => props.onPointerDown(e)}
    onClick={(e) => props.onClick(e)}
    data-testid={`graph-diff-tab-${props.name}`}
  >
    <span aria-hidden="true">{props.side === 'left' ? '›' : '‹'}</span>
  </button>
)
