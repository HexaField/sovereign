// @vitest-environment jsdom
// The pointer side of drag to reorder, on a live DOM and Solid's browser build.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRoot, createSignal } from 'solid-js'
import { createThreadDrag } from './thread-drag-controller.js'
import type { DragThread } from './thread-drag.js'

const ROW = 20
const disposers: Array<() => void> = []

afterEach(() => {
  for (const d of disposers.splice(0)) d()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

/** A list of 20px rows from y = 0, one per thread, with its drag controller. */
function setup(initial: DragThread[]) {
  vi.useFakeTimers()
  const list = document.body.appendChild(document.createElement('div'))
  list.getBoundingClientRect = () => ({ top: 0, bottom: 1000 }) as DOMRect
  const clicks: string[] = []
  initial.forEach((t, i) => {
    const row = list.appendChild(document.createElement('div'))
    row.setAttribute('data-thread-row', t.id)
    row.getBoundingClientRect = () => ({ top: i * ROW, bottom: (i + 1) * ROW }) as DOMRect
    row.addEventListener('click', () => clicks.push(t.id))
  })
  const onReorder = vi.fn()
  const [items, setItems] = createSignal(initial)
  const drag = createRoot((dispose) => {
    const d = createThreadDrag({ items, container: () => list, onReorder })
    disposers.push(() => {
      d.dispose()
      dispose()
    })
    return d
  })
  const row = (id: string) => list.querySelector<HTMLElement>(`[data-thread-row="${id}"]`)!
  return { drag, list, row, clicks, onReorder, setItems }
}

function pointer(type: string, y: number, buttons = type === 'pointerup' ? 0 : 1): PointerEvent {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 5, clientY: y, button: 0, buttons })
  Object.defineProperties(e, { pointerId: { value: 1 }, pointerType: { value: 'mouse' } })
  return e as PointerEvent
}

const three: DragThread[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]

describe('createThreadDrag', () => {
  it('drags a row with the mouse and drops it where the pointer is', () => {
    const { drag, row, clicks, onReorder } = setup(three)
    drag.onRowPointerDown(pointer('pointerdown', 45), 'c')
    window.dispatchEvent(pointer('pointermove', 2))
    expect(drag.target()).toEqual({ index: 0 })
    window.dispatchEvent(pointer('pointerup', 2))
    row('c').click()
    expect(onReorder).toHaveBeenCalledWith({ ids: ['c', 'a', 'b'] })
    expect(clicks).toEqual([])
  })

  it('stays a click below the movement threshold', () => {
    const { drag, row, clicks, onReorder } = setup(three)
    drag.onRowPointerDown(pointer('pointerdown', 45), 'c')
    window.dispatchEvent(pointer('pointermove', 42))
    window.dispatchEvent(pointer('pointerup', 42))
    row('c').click()
    expect(onReorder).not.toHaveBeenCalled()
    expect(clicks).toEqual(['c'])
  })

  it('does not open the row when the button comes up after Escape', async () => {
    const { drag, row, clicks, onReorder } = setup(three)
    drag.onRowPointerDown(pointer('pointerdown', 45), 'c')
    window.dispatchEvent(pointer('pointermove', 2))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await vi.advanceTimersByTimeAsync(500)
    window.dispatchEvent(pointer('pointerup', 45))
    row('c').click()
    expect(onReorder).not.toHaveBeenCalled()
    expect(clicks).toEqual([])
    // Only that one click: the next one opens the row.
    await vi.advanceTimersByTimeAsync(0)
    row('c').click()
    expect(clicks).toEqual(['c'])
  })

  it('cancels when the button was released out of sight (a move with no button down)', () => {
    const { drag, onReorder } = setup(three)
    drag.onRowPointerDown(pointer('pointerdown', 45), 'c')
    window.dispatchEvent(pointer('pointermove', 2))
    window.dispatchEvent(pointer('pointermove', 3, 0))
    expect(drag.draggingId()).toBeNull()
    window.dispatchEvent(pointer('pointerup', 3))
    expect(onReorder).not.toHaveBeenCalled()
  })

  it('names the pin change from the list as it is now, not as it was at the last move', () => {
    const { drag, setItems } = setup([{ id: 'a', pinnedAt: 5 }, { id: 'b' }, { id: 'c' }])
    drag.onRowPointerDown(pointer('pointerdown', 45), 'c')
    window.dispatchEvent(pointer('pointermove', 2))
    expect(drag.target()).toEqual({ index: 0, pinned: true })
    // Another device unpins `a` while the pointer rests.
    setItems(three)
    expect(drag.target()).toEqual({ index: 0 })
  })

  it('drops nothing when the list closed under the drag', () => {
    const { drag, list, onReorder } = setup(three)
    drag.onRowPointerDown(pointer('pointerdown', 45), 'c')
    window.dispatchEvent(pointer('pointermove', 2))
    list.remove()
    window.dispatchEvent(pointer('pointerup', 2))
    expect(onReorder).not.toHaveBeenCalled()
  })
})
