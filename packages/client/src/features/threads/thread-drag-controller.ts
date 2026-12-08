// Drag to reorder a thread list: pointer handling. Pointer events, so a mouse,
// a pen and a finger all work.
//
// - The ⠿ grip starts a drag with any pointer. It has `touch-action: none`, so
//   on a phone a finger on the grip drags instead of scrolling the list.
// - A mouse can also drag the row itself once it moves a few pixels; a plain
//   click (no movement) still opens the thread. Touch on the row keeps
//   scrolling, and a long-press keeps opening the ⋯ menu.
// - Buttons, links' own controls and text fields in a row never start a drag.
// - Near the list's top or bottom edge the list scrolls; Escape cancels, and so
//   does a release the page never saw, or a list that closed under the drag.
//
// - With folders (`onMoveToFolder`): dropping on a folder's block (its row and,
//   when open, its threads: `data-drop-folder="<id>"`) files the thread there,
//   and a thread dragged above or below its own folder's block (`section`) goes
//   back to the main list.
//
// Rows are the elements carrying `data-thread-row="<id>"` inside `container`
// (and, with `list`, `data-drag-list="<list>"`), in the same order as `items()`.

import { createMemo, createSignal } from 'solid-js'
import { autoScrollStep, dropIndexAt, planDrop, type DragThread, type ReorderPlan } from './thread-drag.js'

/**
 * Where a drag would drop now. `pinned` is set when the drop pins (true) or
 * unpins (false). `folderId` is set for a move instead of a reorder: into that
 * folder, or (`null`) out of the folder into the main list; `index` is then -1.
 */
export interface DropTarget {
  index: number
  pinned?: boolean
  folderId?: string | null
}

export interface ThreadDragOptions<T extends DragThread> {
  /** The threads in the order the list shows them. */
  items: () => readonly T[]
  /** The element that scrolls and holds the rows. */
  container: () => HTMLElement | undefined
  /** Only rows marked `data-drag-list="<list>"` belong to this list (several lists share one container). */
  list?: string
  /** Apply a drop. */
  onReorder: (plan: ReorderPlan) => void
  /** File the dragged thread in a folder, or (`null`) take it out of its folder. Enables folder drops. */
  onMoveToFolder?: (id: string, folderId: string | null) => void
  /** The folder this list is (undefined: the main list). Its own block is not a drop target. */
  ownFolder?: string
  /** The folder's block (its row and threads): a drop outside it takes the thread out. */
  section?: () => HTMLElement | undefined
}

/** Movement (px) before a pressed row or grip turns into a drag. */
const MOUSE_THRESHOLD = 5
const GRIP_THRESHOLD = 3

/** Elements inside a row that keep their own pointer behaviour. */
const OWN_POINTER = 'button, input, textarea, select, [contenteditable="true"], [data-no-drag]'

export function createThreadDrag<T extends DragThread>(opts: ThreadDragOptions<T>) {
  const [draggingId, setDraggingId] = createSignal<string | null>(null)
  const [index, setIndex] = createSignal<number | null>(null)
  // The folder move under the pointer (see `folderMove`); undefined: a reorder.
  const [moveTo, setMoveTo] = createSignal<string | null | undefined>(undefined)
  // From the list as it is now: it can change under a pointer that rests.
  // Null where a drop would change nothing, so no line shows there.
  const target = createMemo<DropTarget | null>(() => {
    const id = draggingId()
    if (!id) return null
    const folderId = moveTo()
    if (folderId !== undefined) return { index: -1, folderId }
    const at = index()
    if (at === null) return null
    const plan = planDrop(opts.items(), id, at)
    if (!plan) return null
    return { index: at, ...(plan.pinned !== undefined ? { pinned: plan.pinned } : {}) }
  })

  let press: { id: string; pointerId: number; x: number; y: number; threshold: number } | null = null
  let lastX = 0
  let lastY = 0
  let frame = 0
  let bodyUserSelect = ''

  function rows(): HTMLElement[] {
    const all = Array.from(opts.container()?.querySelectorAll<HTMLElement>('[data-thread-row]') ?? [])
    return opts.list ? all.filter((r) => r.dataset.dragList === opts.list) : all
  }

  /** The folder move the pointer is over, if any: another folder's block, or (null) outside this folder's. */
  function folderMove(): string | null | undefined {
    if (!opts.onMoveToFolder) return undefined
    const el = opts.container()
    if (!el) return undefined
    for (const row of el.querySelectorAll<HTMLElement>('[data-drop-folder]')) {
      const id = row.dataset.dropFolder
      if (!id || id === opts.ownFolder) continue
      const r = row.getBoundingClientRect()
      if (lastY >= r.top && lastY < r.bottom && lastX >= r.left && lastX <= r.right) return id
    }
    const block = opts.ownFolder ? opts.section?.() : undefined
    if (block) {
      const r = block.getBoundingClientRect()
      if (lastY < r.top || lastY > r.bottom) return null
    }
    return undefined
  }

  function retarget(): void {
    if (!draggingId()) return
    const move = folderMove()
    setMoveTo(move)
    if (move !== undefined) return
    setIndex(
      dropIndexAt(
        rows().map((r) => r.getBoundingClientRect()),
        lastY
      )
    )
  }

  function tick(): void {
    frame = 0
    const el = opts.container()
    if (!draggingId() || !el) return
    const step = autoScrollStep(el.getBoundingClientRect(), lastY)
    if (step) {
      const before = el.scrollTop
      el.scrollTop += step
      if (el.scrollTop !== before) retarget()
    }
    frame = requestAnimationFrame(tick)
  }

  function begin(id: string, y: number): void {
    setDraggingId(id)
    lastY = y
    bodyUserSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    document.getSelection()?.removeAllRanges()
    retarget()
    frame = requestAnimationFrame(tick)
  }

  function end(drop: boolean): void {
    const id = draggingId()
    const t = target()
    if (!id) return
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    setDraggingId(null)
    setIndex(null)
    setMoveTo(undefined)
    document.body.style.userSelect = bodyUserSelect
    // The click that ends a mouse drag must not also open the row.
    swallowNextClick()
    if (!drop || !t || !opts.container()?.isConnected) return
    if (t.folderId !== undefined) {
      opts.onMoveToFolder?.(id, t.folderId)
      return
    }
    const plan = planDrop(opts.items(), id, t.index)
    if (plan) opts.onReorder(plan)
  }

  function onMove(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointerId) return
    // The button came up where the page got no `pointerup` (a native menu, another window).
    if (e.buttons === 0) {
      release()
      end(false)
      return
    }
    lastX = e.clientX
    lastY = e.clientY
    if (!draggingId()) {
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < press.threshold) return
      begin(press.id, e.clientY)
    }
    e.preventDefault()
    retarget()
  }

  function onUp(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointerId) return
    release()
    end(true)
  }

  function onCancel(e: PointerEvent): void {
    if (!press || e.pointerId !== press.pointerId) return
    release()
    end(false)
  }

  function onKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || !draggingId()) return
    e.preventDefault()
    e.stopPropagation()
    release()
    end(false)
    // The button is still down: its release, later, must not open the row.
    swallowClickOfThisPress()
  }

  function listen(): void {
    window.addEventListener('pointermove', onMove, { passive: false })
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
  }

  function release(): void {
    press = null
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
    window.removeEventListener('keydown', onKey, true)
  }

  function swallowNextClick(): void {
    const swallow = (e: Event) => {
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('click', swallow, { capture: true, once: true })
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
  }

  function swallowClickOfThisPress(): void {
    const done = (e: Event) => {
      window.removeEventListener('pointerup', done, true)
      window.removeEventListener('pointerdown', done, true)
      if (e.type === 'pointerup') swallowNextClick()
    }
    window.addEventListener('pointerup', done, true)
    window.addEventListener('pointerdown', done, true)
  }

  function startPress(e: PointerEvent, id: string, threshold: number): void {
    if (press || draggingId()) return
    press = { id, pointerId: e.pointerId, x: e.clientX, y: e.clientY, threshold }
    lastX = e.clientX
    lastY = e.clientY
    listen()
  }

  return {
    /** The id of the thread being dragged, or null. */
    draggingId,
    /** Where it would drop now, or null (no drag, or a drop that changes nothing). */
    target,
    /** True when the drop line belongs above row `index` (0..n; n: below the last). */
    lineAt: (index: number) => target()?.index === index,
    /** The folder move a drop would make now: a folder id, `null` (out of the folder), or undefined (none). */
    folderTarget: () => target()?.folderId,
    /** pointerdown on a row's ⠿ grip: any pointer drags. */
    onGripPointerDown(e: PointerEvent, id: string): void {
      if (e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      startPress(e, id, GRIP_THRESHOLD)
    },
    /** pointerdown on a row: a mouse drags once it moves; touch and pen scroll as before. */
    onRowPointerDown(e: PointerEvent, id: string): void {
      if (e.pointerType !== 'mouse' || e.button !== 0) return
      if ((e.target as Element | null)?.closest?.(OWN_POINTER)) return
      startPress(e, id, MOUSE_THRESHOLD)
    },
    /** Stop listening (component cleanup). */
    dispose(): void {
      release()
      if (draggingId()) end(false)
    }
  }
}

export type ThreadDrag = ReturnType<typeof createThreadDrag>
