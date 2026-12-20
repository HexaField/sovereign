// @vitest-environment jsdom
// The tab strip: a click selects, a drag past the threshold moves the tab (and does not select it),
// Alt+Shift+Arrow moves it with the keyboard, a middle click closes it.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render } from 'solid-js/web'
import { FileTabs } from './FileTabs.js'

const PATHS = ['/r/a.ts', '/r/b.ts', '/r/c.ts']

let dispose: (() => void) | undefined
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  ;(globalThis as { CSS?: unknown }).CSS ??= { escape: (s: string) => s }
  // jsdom has no layout: each tab is 100 wide, in order, and the strip is 300 wide.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const path = this.dataset.fileTab
    if (!path) return { left: 0, right: 300, top: 0, bottom: 40, width: 300, height: 40, x: 0, y: 0 } as DOMRect
    const left = PATHS.indexOf(path) * 100
    return { left, right: left + 100, top: 0, bottom: 40, width: 100, height: 40, x: left, y: 0 } as DOMRect
  })
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mount() {
  const calls = { select: [] as string[], close: [] as string[], move: [] as Array<[string, string | null]> }
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(
    () => (
      <FileTabs
        paths={PATHS}
        shown="/r/a.ts"
        dirty={false}
        onSelect={(p) => calls.select.push(p)}
        onClose={(p) => calls.close.push(p)}
        onMove={(p, before) => calls.move.push([p, before])}
      />
    ),
    root
  )
  const tab = (path: string) => root.querySelector<HTMLElement>(`[data-file-tab="${path}"]`)!
  return { root, calls, tab, button: (path: string) => tab(path).querySelector<HTMLElement>('[role=tab]')! }
}

const pointer = (type: string, x: number, target: EventTarget = window, init: PointerEventInit = {}) =>
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, clientX: x, clientY: 10, pointerId: 1, isPrimary: true, ...init })
  )

describe('FileTabs: reordering', () => {
  it('moves a tab dragged past the threshold to where it is dropped, and does not select it', () => {
    const { calls, tab, button } = mount()
    pointer('pointerdown', 250, tab('/r/c.ts'), { pointerType: 'mouse', button: 0 })
    pointer('pointermove', 240)
    expect(calls.move).toEqual([])
    pointer('pointermove', 20)
    expect(document.querySelectorAll('[data-testid=file-tab-drop]').length).toBe(1)
    pointer('pointerup', 20)
    expect(calls.move).toEqual([['/r/c.ts', '/r/a.ts']])
    // The click that ends a drag selects nothing.
    button('/r/c.ts').click()
    expect(calls.select).toEqual([])
    expect(document.querySelectorAll('[data-testid=file-tab-drop]').length).toBe(0)
  })

  it('drops at the end past the last tab', () => {
    const { calls, tab } = mount()
    pointer('pointerdown', 50, tab('/r/a.ts'), { pointerType: 'mouse', button: 0 })
    pointer('pointermove', 290)
    pointer('pointerup', 290)
    expect(calls.move).toEqual([['/r/a.ts', null]])
  })

  it('treats a press that moves less than the threshold as a click', async () => {
    const { calls, tab, button } = mount()
    pointer('pointerdown', 150, tab('/r/b.ts'), { pointerType: 'mouse', button: 0 })
    pointer('pointermove', 152)
    pointer('pointerup', 152)
    button('/r/b.ts').click()
    expect(calls.move).toEqual([])
    expect(calls.select).toEqual(['/r/b.ts'])
  })

  it('selects a tab again after a drag, on the next click', async () => {
    const { calls, tab, button } = mount()
    pointer('pointerdown', 250, tab('/r/c.ts'), { pointerType: 'mouse', button: 0 })
    pointer('pointermove', 20)
    pointer('pointerup', 20)
    await new Promise((r) => setTimeout(r, 5))
    button('/r/c.ts').click()
    expect(calls.select).toEqual(['/r/c.ts'])
  })

  it('does not drag with a finger that moves before the hold (a swipe scrolls the strip)', () => {
    const { calls, tab } = mount()
    pointer('pointerdown', 250, tab('/r/c.ts'), { pointerType: 'touch', button: 0 })
    pointer('pointermove', 20)
    pointer('pointerup', 20)
    expect(calls.move).toEqual([])
  })

  it('drags with a finger that held first', () => {
    vi.useFakeTimers()
    try {
      const { calls, tab } = mount()
      pointer('pointerdown', 250, tab('/r/c.ts'), { pointerType: 'touch', button: 0 })
      vi.advanceTimersByTime(400)
      pointer('pointermove', 20)
      pointer('pointerup', 20)
      expect(calls.move).toEqual([['/r/c.ts', '/r/a.ts']])
    } finally {
      vi.useRealTimers()
    }
  })

  it('moves a tab one place with Alt+Shift+Arrow', () => {
    const { calls, button } = mount()
    const key = (path: string, k: string) =>
      button(path).dispatchEvent(new KeyboardEvent('keydown', { key: k, altKey: true, shiftKey: true, bubbles: true }))
    key('/r/b.ts', 'ArrowLeft')
    key('/r/b.ts', 'ArrowRight')
    key('/r/a.ts', 'ArrowLeft')
    expect(calls.move).toEqual([
      ['/r/b.ts', '/r/a.ts'],
      ['/r/b.ts', null]
    ])
  })
})

describe('FileTabs: the rest still works', () => {
  it('a click selects, the ✕ closes, a middle click closes', () => {
    const { calls, tab, button } = mount()
    button('/r/b.ts').click()
    expect(calls.select).toEqual(['/r/b.ts'])
    tab('/r/a.ts').querySelector<HTMLElement>('[aria-label^="Close"]')!.click()
    button('/r/c.ts').dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
    expect(calls.close).toEqual(['/r/a.ts', '/r/c.ts'])
  })
})

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('FileTabs: copy path', () => {
  let writeText: ReturnType<typeof vi.fn>
  beforeEach(() => {
    writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
  })
  const menuItems = () =>
    [...document.querySelectorAll('[data-testid=tree-context-menu] button')].map((b) => b.textContent)

  it('a right click on a tab opens a menu with only "Copy path", which copies the absolute path', async () => {
    const { tab, calls } = mount()
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 30 })
    tab('/r/b.ts').dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    expect(menuItems()).toEqual(['Copy path'])
    ;(document.querySelector('[data-testid=tree-context-menu] button') as HTMLElement).click()
    await flush()
    expect(writeText).toHaveBeenCalledWith('/r/b.ts')
    expect(document.querySelector('[data-testid=tree-context-menu]')).toBeNull()
    expect(calls.select).toEqual([])
  })

  it('the menu closes on Escape', () => {
    const { tab } = mount()
    tab('/r/a.ts').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    expect(menuItems()).toEqual(['Copy path'])
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(document.querySelector('[data-testid=tree-context-menu]')).toBeNull()
  })

  it('a finger that holds and lets go without moving copies the path, and neither drags nor selects', async () => {
    vi.useFakeTimers()
    try {
      const { calls, tab, button } = mount()
      pointer('pointerdown', 250, tab('/r/c.ts'), { pointerType: 'touch', button: 0 })
      vi.advanceTimersByTime(400)
      pointer('pointermove', 252)
      pointer('pointerup', 252)
      // The browser's own long-press menu is suppressed, and ours does not open for a finger.
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      tab('/r/c.ts').dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(true)
      expect(document.querySelector('[data-testid=tree-context-menu]')).toBeNull()
      button('/r/c.ts').click()
      await vi.advanceTimersByTimeAsync(0)
      expect(writeText).toHaveBeenCalledWith('/r/c.ts')
      expect(calls.move).toEqual([])
      expect(calls.select).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a quick tap, and a hold that moves into a drag, do not copy', async () => {
    vi.useFakeTimers()
    try {
      const { calls, tab } = mount()
      pointer('pointerdown', 250, tab('/r/c.ts'), { pointerType: 'touch', button: 0 })
      vi.advanceTimersByTime(100)
      pointer('pointerup', 250)
      pointer('pointerdown', 250, tab('/r/c.ts'), { pointerType: 'touch', button: 0 })
      vi.advanceTimersByTime(400)
      pointer('pointermove', 20)
      pointer('pointerup', 20)
      await vi.advanceTimersByTimeAsync(0)
      expect(writeText).not.toHaveBeenCalled()
      expect(calls.move).toEqual([['/r/c.ts', '/r/a.ts']])
    } finally {
      vi.useRealTimers()
    }
  })
})
