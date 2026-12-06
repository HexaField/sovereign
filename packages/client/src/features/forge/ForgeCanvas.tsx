// The Forge canvas: a 2D <canvas> with wheel zoom, drag pan and (touch)
// pinch zoom and double-tap zoom. Only the user moves the camera (pan, zoom,
// Fit); it is kept per membrane. A mouse or pen drags cards inside their
// regions (shift-click and a shift-drag box pick several; the arrow keys
// nudge them). Redraws only when an input changes (one rAF per change), keeps
// animating only while a visible agent ring pulses, and draws at the device
// pixel ratio. A drag redraws only its cards and their lines over a base
// drawn once without them.

import { createEffect, onCleanup, onMount, type Component } from 'solid-js'
import type { AgentOverlay, CanvasPosition } from '@sovereign/core'
import { loadCamera, saveCamera } from './camera.js'
import { applyPositions, cardsInBox, movable, moveCards } from './positions.js'
import { drawFrame, HEADER_H, type FrameInput } from './render.js'
import type { Ruler } from './ruler.js'
import { bandIndexOf, hitAt as sceneHitAt, isLit, type Scene } from './scene.js'
import { DEFAULT_PALETTE, type Palette } from './style.js'
import { currentTheme } from '../theme/store.js'
import {
  DOUBLE_TAP_ZOOM,
  TAP_SLOP,
  gestureDown,
  gestureMove,
  gestureUp,
  idleGesture,
  isDoubleTap,
  type Gesture,
  type Tap
} from './gesture.js'
import {
  fitRect,
  openingView,
  pan,
  screenRectText,
  screenToWorld,
  wheelFactor,
  zoomAt,
  type Point,
  type Viewport
} from './viewport.js'

export interface CanvasHandle {
  /** Fit the cards in focus. */
  fit(): void
  viewport(): Viewport
  /** Move the picked cards by (dx, dy) world px; false when none of them moves. */
  nudge(dx: number, dy: number): boolean
  /** Drop the shift-picked cards; false when none were picked. */
  clearSelection(): boolean
}

export interface ForgeCanvasProps {
  /** The camera is kept per membrane. */
  membrane: () => string
  scene: () => Scene | null
  overlays: () => Map<string, AgentOverlay>
  selectedId: () => string | null
  highlight: () => Set<string> | undefined
  /** The ruler's priority numbers and per-region counts. */
  marks?: () => Pick<Ruler, 'priority' | 'inFocus'> | undefined
  onSelect: (id: string | null) => void
  /** Cards the user moved, as places to store (region-local x, world y). */
  onMove?: (positions: CanvasPosition[]) => void
  /** A right-click on a node or tree card, at canvas (CSS pixel) coordinates. */
  onMenu?: (id: string, x: number, y: number) => void
  /** Every viewport change (pan, zoom, resize), in CSS pixels. */
  onViewport?: (vp: Viewport, width: number, height: number) => void
  ref?: (h: CanvasHandle) => void
}

function readPalette(el: Element): Palette {
  const cs = getComputedStyle(el)
  const v = (name: string, fallback: string): string => cs.getPropertyValue(name).trim() || fallback
  return {
    bg: v('--c-bg', DEFAULT_PALETTE.bg),
    raised: v('--c-bg-raised', DEFAULT_PALETTE.raised),
    border: v('--c-border', DEFAULT_PALETTE.border),
    text: v('--c-text', DEFAULT_PALETTE.text),
    muted: v('--c-text-muted', DEFAULT_PALETTE.muted),
    accent: v('--c-accent', DEFAULT_PALETTE.accent),
    past: DEFAULT_PALETTE.past
  }
}

/** Bounds of the cards in focus (and the past's bands), else of all drawn, else the whole layout. */
export function focusBounds(s: Scene): { minX: number; maxX: number; minY: number; maxY: number } {
  const box = (lit: boolean) => {
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    const add = (r: { x: number; y: number; w: number; h: number }): void => {
      minX = Math.min(minX, r.x)
      maxX = Math.max(maxX, r.x + r.w)
      minY = Math.min(minY, r.y)
      maxY = Math.max(maxY, r.y + r.h)
    }
    for (const id of s.visible) {
      if (s.collapsed.bandOf.has(id) || (lit && s.dimmed.has(id))) continue
      const p = s.layout.nodes.get(id)
      if (p) add(p)
    }
    if (!lit || !s.dimmed.size) for (const b of s.collapsed.bands) add(b)
    return Number.isFinite(minX) ? { minX, maxX, minY, maxY } : null
  }
  return box(true) ?? box(false) ?? s.layout.bounds
}

interface Drag {
  /** The card pressed. */
  id: string
  start: Point
  /** World top-left of each moving card at the start. */
  from: Map<string, { x: number; y: number }>
  moved: boolean
  last: CanvasPosition[]
}

const ForgeCanvas: Component<ForgeCanvasProps> = (props) => {
  let wrap!: HTMLDivElement
  let canvas!: HTMLCanvasElement
  // Scratch layers the size of the frame: faded cards (blurred onto it), and a drag's base.
  const dimCanvas = document.createElement('canvas')
  const baseCanvas = document.createElement('canvas')
  let vp: Viewport = { tx: 0, ty: 0, scale: 0.6 }
  let width = 0
  let height = 0
  let placedFor: string | null = null
  let frame = 0
  let hover: string | null = null
  let palette: Palette = DEFAULT_PALETTE
  let selection = new Set<string>()
  let drag: Drag | null = null
  let box: { a: Point; b: Point } | null = null

  const schedule = (): void => {
    if (frame) return
    frame = requestAnimationFrame(draw)
  }

  const input = (scene: Scene, extra: Partial<FrameInput> = {}): FrameInput => ({
    scene,
    vp,
    width,
    height,
    dpr: window.devicePixelRatio || 1,
    palette,
    overlays: props.overlays(),
    selectedId: props.selectedId(),
    hoverId: hover,
    time: performance.now(),
    highlight: props.highlight(),
    marks: props.marks?.(),
    selection,
    box: box
      ? {
          x: Math.min(box.a.x, box.b.x),
          y: Math.min(box.a.y, box.b.y),
          w: Math.abs(box.b.x - box.a.x),
          h: Math.abs(box.b.y - box.a.y)
        }
      : undefined,
    dimLayer: dimCanvas.getContext('2d') ?? undefined,
    ...extra
  })

  function draw(): void {
    frame = 0
    const scene = props.scene()
    const ctx = canvas.getContext('2d')
    if (!ctx || !width || !height) return
    if (!scene) {
      const dpr = window.devicePixelRatio || 1
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.fillStyle = palette.bg
      ctx.fillRect(0, 0, width, height)
      return
    }
    if (drag?.moved) {
      // The base (everything but the dragged cards), then those cards and their lines.
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.globalAlpha = 1
      ctx.drawImage(baseCanvas, 0, 0)
      drawFrame(ctx, input(scene, { only: new Set(drag.from.keys()), dimLayer: undefined }))
      return
    }
    const stats = drawFrame(ctx, input(scene))
    canvas.dataset.nodesDrawn = String(stats.nodesDrawn)
    canvas.dataset.bandsDrawn = String(stats.bandsDrawn)
    // The viewport, for browser tests of pan and pinch.
    canvas.dataset.scale = vp.scale.toFixed(4)
    canvas.dataset.tx = vp.tx.toFixed(1)
    canvas.dataset.ty = vp.ty.toFixed(1)
    // The selected card on screen, for browser tests that drag it.
    const sel = props.selectedId()
    const placed = sel ? scene.layout.nodes.get(sel) : undefined
    if (placed) canvas.dataset.selectedRect = screenRectText(vp, placed)
    else delete canvas.dataset.selectedRect
    if (stats.animating) schedule()
  }

  let saveTimer: ReturnType<typeof setTimeout> | undefined
  const setVp = (next: Viewport): void => {
    vp = next
    props.onViewport?.(vp, width, height)
    const membrane = placedFor
    clearTimeout(saveTimer)
    if (membrane !== null) saveTimer = setTimeout(() => saveCamera(membrane, vp), 300)
    schedule()
  }

  /** The membrane's stored camera, or the opening view the first time. */
  const place = (s: Scene): void => {
    placedFor = props.membrane()
    vp = loadCamera(placedFor) ?? openingView(width, { minY: s.layout.bounds.minY - HEADER_H })
    props.onViewport?.(vp, width, height)
  }

  /** The cards a nudge or drag of `id` moves: the shift-picked ones with it, else it alone. */
  const moving = (s: Scene, ids: Iterable<string>): Map<string, { x: number; y: number }> => {
    const from = new Map<string, { x: number; y: number }>()
    for (const id of ids) {
      const p = s.layout.nodes.get(id)
      if (movable(p) && isLit(s, id)) from.set(id, { x: p.x, y: p.y })
    }
    return from
  }

  const handle: CanvasHandle = {
    fit() {
      const s = props.scene()
      if (!s || !width) return
      const b = focusBounds(s)
      const fitted = fitRect({ ...b, minY: b.minY - HEADER_H }, width, height)
      // A single node or a short stack should not blow up past full detail.
      setVp(fitted.scale > 1 ? zoomAt(fitted, width / 2, height / 2, 1 / fitted.scale) : fitted)
    },
    viewport: () => vp,
    nudge(dx, dy) {
      const s = props.scene()
      const sel = props.selectedId()
      if (!s || !props.onMove) return false
      const from = moving(s, selection.size ? selection : sel ? [sel] : [])
      if (!from.size) return false
      const positions = moveCards(s.layout, from, dx, dy)
      applyPositions(s.layout, positions)
      props.onMove(positions)
      schedule()
      return true
    },
    clearSelection() {
      if (!selection.size) return false
      selection = new Set()
      schedule()
      return true
    }
  }

  const resize = (): void => {
    const r = wrap.getBoundingClientRect()
    width = Math.max(1, Math.floor(r.width))
    height = Math.max(1, Math.floor(r.height))
    const dpr = window.devicePixelRatio || 1
    for (const c of [canvas, dimCanvas, baseCanvas]) {
      c.width = Math.round(width * dpr)
      c.height = Math.round(height * dpr)
    }
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`
    const s = props.scene()
    if (placedFor === null && s) place(s)
    setVp(vp)
  }

  onMount(() => {
    palette = readPalette(wrap)
    props.ref?.(handle)
    const ro = new ResizeObserver(resize)
    ro.observe(wrap)
    resize()
    // A DPR change (window moved to another screen, browser zoom) needs a resize.
    let mq: MediaQueryList | null = null
    const watchDpr = (): void => {
      mq?.removeEventListener('change', onDpr)
      mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      mq.addEventListener('change', onDpr)
    }
    const onDpr = (): void => {
      resize()
      watchDpr()
    }
    watchDpr()
    onCleanup(() => {
      ro.disconnect()
      mq?.removeEventListener('change', onDpr)
      if (frame) cancelAnimationFrame(frame)
      clearTimeout(saveTimer)
      if (placedFor !== null) saveCamera(placedFor, vp)
    })
  })

  // Redraw on any input change; filters, focus and search never move the camera.
  createEffect(() => {
    const s = props.scene()
    const membrane = props.membrane()
    props.overlays()
    props.selectedId()
    props.highlight()
    props.marks?.()
    if (s && width && placedFor !== membrane) {
      if (placedFor !== null) saveCamera(placedFor, vp)
      selection = new Set()
      place(s)
    }
    schedule()
  })
  createEffect(() => {
    currentTheme()
    if (wrap) {
      // The theme class flips before styles apply; read on the next frame.
      requestAnimationFrame(() => {
        palette = readPalette(wrap)
        schedule()
      })
    }
  })

  // ── Input ─────────────────────────────────────────────────────────
  // Every active pointer (gesture.ts): one pans, two pinch-zoom. A mouse or
  // pen pressed on a card drags it; with shift it draws a box (or, without
  // moving, picks or drops the card).
  let gesture: Gesture = idleGesture()
  let lastTap: Tap | null = null
  const local = (e: { clientX: number; clientY: number }) => {
    const r = canvas.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const hitAt = (sx: number, sy: number): string | null => {
    const s = props.scene()
    if (!s) return null
    const w = screenToWorld(vp, sx, sy)
    return sceneHitAt(s, w.x, w.y)
  }

  const onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return
    canvas.setPointerCapture(e.pointerId)
    const p = local(e)
    const s = props.scene()
    if (s && e.pointerType !== 'touch' && !gesture.pointers.length) {
      if (e.shiftKey) {
        box = { a: p, b: p }
        return
      }
      const id = hitAt(p.x, p.y)
      if (id && props.onMove && movable(s.layout.nodes.get(id))) {
        const from = moving(s, selection.has(id) ? selection : [id])
        drag = { id, start: p, from, moved: false, last: [] }
        return
      }
    }
    gesture = gestureDown(gesture, e.pointerId, p)
  }
  const onPointerMove = (e: PointerEvent): void => {
    const p = local(e)
    if (box) {
      box.b = p
      schedule()
      return
    }
    const s = props.scene()
    if (drag && s) {
      if (!drag.moved && Math.hypot(p.x - drag.start.x, p.y - drag.start.y) < TAP_SLOP) return
      if (!drag.moved) {
        drag.moved = true
        canvas.style.cursor = 'grabbing'
        const base = baseCanvas.getContext('2d')
        if (base) drawFrame(base, input(s, { skip: new Set(drag.from.keys()) }))
      }
      drag.last = moveCards(s.layout, drag.from, (p.x - drag.start.x) / vp.scale, (p.y - drag.start.y) / vp.scale)
      applyPositions(s.layout, drag.last)
      schedule()
      return
    }
    if (gesture.pointers.some((x) => x.id === e.pointerId)) {
      const next = gestureMove(gesture, vp, e.pointerId, p)
      gesture = next.gesture
      if (next.vp !== vp) {
        canvas.style.cursor = 'grabbing'
        setVp(next.vp)
      }
      return
    }
    if (e.pointerType !== 'mouse') return
    const id = hitAt(p.x, p.y)
    if (id !== hover) {
      hover = id
      canvas.style.cursor = id ? 'pointer' : 'grab'
      schedule()
    }
  }
  const onPointerUp = (e: PointerEvent): void => {
    const p = local(e)
    const s = props.scene()
    if (box) {
      const { a } = box
      box = null
      if (s && Math.hypot(p.x - a.x, p.y - a.y) >= TAP_SLOP) {
        const w0 = screenToWorld(vp, Math.min(a.x, p.x), Math.min(a.y, p.y))
        const w1 = screenToWorld(vp, Math.max(a.x, p.x), Math.max(a.y, p.y))
        const ids = cardsInBox(s.layout, { x: w0.x, y: w0.y, w: w1.x - w0.x, h: w1.y - w0.y }, (id) => isLit(s, id))
        selection = new Set([...selection, ...ids])
      } else {
        // A shift-click picks a card, or drops it from the picked ones.
        const id = hitAt(p.x, p.y)
        if (id && s && movable(s.layout.nodes.get(id))) {
          selection = new Set(selection)
          if (!selection.delete(id)) selection.add(id)
        }
      }
      schedule()
      return
    }
    if (drag) {
      const d = drag
      drag = null
      canvas.style.cursor = hover ? 'pointer' : 'grab'
      if (d.moved) {
        if (d.last.length) props.onMove?.(d.last)
        schedule()
        return
      }
      if (!selection.has(d.id)) selection = new Set()
      props.onSelect(d.id)
      schedule()
      return
    }
    const up = gestureUp(gesture, e.pointerId)
    if (up.gesture === gesture) return
    gesture = up.gesture
    if (gesture.pointers.length) return
    canvas.style.cursor = hover ? 'pointer' : 'grab'
    if (!up.tap) return
    // Touch: a second tap close by zooms in about it (mouse clicks stay as they were).
    if (e.pointerType !== 'mouse') {
      const tap = { at: e.timeStamp, p }
      if (isDoubleTap(lastTap, tap)) {
        lastTap = null
        setVp(zoomAt(vp, p.x, p.y, DOUBLE_TAP_ZOOM))
        return
      }
      lastTap = tap
    }
    const id = hitAt(p.x, p.y)
    const band = id ? bandIndexOf(id) : null
    if (band !== null) {
      // A band opens up: zoom in around it until its nodes show.
      setVp(zoomAt(vp, p.x, p.y, Math.max(1.2, 0.5 / vp.scale)))
      return
    }
    if (selection.size) {
      selection = new Set()
      schedule()
    }
    props.onSelect(id)
  }
  const onPointerCancel = (e: PointerEvent): void => {
    if (drag?.moved) {
      // Put the cards back where they were.
      const s = props.scene()
      if (s) applyPositions(s.layout, moveCards(s.layout, drag.from, 0, 0))
    }
    drag = null
    box = null
    gesture = gestureUp(gesture, e.pointerId).gesture
    schedule()
  }
  const onContextMenu = (e: MouseEvent): void => {
    const p = local(e)
    const id = hitAt(p.x, p.y)
    if (!id || bandIndexOf(id) !== null || !props.onMenu) return
    e.preventDefault()
    props.onMenu(id, p.x, p.y)
  }
  const onWheel = (e: WheelEvent): void => {
    e.preventDefault()
    const p = local(e)
    // Trackpad pinch (ctrlKey) and mouse wheels zoom; a two-finger horizontal scroll pans.
    if (!e.ctrlKey && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      setVp(pan(vp, -e.deltaX, 0))
      return
    }
    if (e.shiftKey) {
      setVp(pan(vp, -e.deltaY, 0))
      return
    }
    setVp(zoomAt(vp, p.x, p.y, wheelFactor(e.deltaY, e.deltaMode)))
  }

  return (
    <div ref={wrap} class="relative h-full w-full overflow-hidden" style={{ 'touch-action': 'none' }}>
      <canvas
        ref={canvas}
        data-testid="forge-canvas"
        class="block"
        style={{ cursor: 'grab' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onContextMenu={onContextMenu}
        onPointerLeave={() => {
          if (hover) {
            hover = null
            schedule()
          }
        }}
        on:wheel={{ handleEvent: onWheel, passive: false }}
      />
    </div>
  )
}

export default ForgeCanvas
