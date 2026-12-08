// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { keepOnScreen } from './keep-on-screen.js'

/** An element that opens at `left` px and is `width` px wide. */
function panel(left: number, width: number): HTMLElement {
  const el = document.createElement('div')
  el.getBoundingClientRect = () => ({ left, right: left + width }) as DOMRect
  return el
}

describe('keepOnScreen', () => {
  it('moves a panel that passes the right edge back inside the window', () => {
    // A phone: the thread name starts at 138 px and the dropdown is 360 px wide.
    window.innerWidth = 390
    const el = panel(138, 360)
    keepOnScreen(el)
    expect(el.style.left).toBe('-120px')
  })

  it('leaves a panel that already fits', () => {
    window.innerWidth = 1440
    const el = panel(138, 360)
    keepOnScreen(el)
    expect(el.style.left).toBe('')
  })
})
