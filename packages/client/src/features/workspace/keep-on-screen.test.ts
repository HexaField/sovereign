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

  it('fits again from its own place when its width changes while open', () => {
    // Opening a folder in the thread picker makes the panel wider.
    window.innerWidth = 390
    let width = 270
    const el = document.createElement('div')
    el.getBoundingClientRect = () => {
      const left = 138 + (parseFloat(el.style.left) || 0)
      return { left, right: left + width } as DOMRect
    }
    keepOnScreen(el)
    expect(el.style.left).toBe('-30px')
    width = 290
    keepOnScreen(el)
    expect(el.style.left).toBe('-50px')
    width = 100
    keepOnScreen(el)
    expect(el.style.left).toBe('')
  })

  it('leaves a panel that already fits', () => {
    window.innerWidth = 1440
    const el = panel(138, 360)
    keepOnScreen(el)
    expect(el.style.left).toBe('')
  })
})
