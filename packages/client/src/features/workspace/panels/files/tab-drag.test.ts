import { describe, it, expect } from 'vitest'
import { dropBefore, keyMove, movedPast, movesTab, releaseAction, type TabBox } from './tab-drag.js'

describe('releaseAction', () => {
  it('a finger held and released without moving copies the path', () => {
    expect(releaseAction({ touch: true, held: true, dragging: false })).toBe('copy')
  })
  it('a hold followed by movement is a drag, not a copy', () => {
    expect(releaseAction({ touch: true, held: true, dragging: true })).toBe('drag')
  })
  it('a quick tap, or a mouse press, is a click', () => {
    expect(releaseAction({ touch: true, held: false, dragging: false })).toBe('click')
    expect(releaseAction({ touch: false, held: true, dragging: false })).toBe('click')
  })
})

describe('movedPast', () => {
  it('is true from the drag threshold on, in any direction', () => {
    expect(movedPast(10, 10, 12, 12)).toBe(false)
    expect(movedPast(10, 10, 15, 10)).toBe(true)
    expect(movedPast(10, 10, 10, 4)).toBe(true)
  })
})

// Three tabs, each 100 wide: a 0–100, b 100–200, c 200–300.
const boxes: TabBox[] = [
  { path: 'a', left: 0, right: 100 },
  { path: 'b', left: 100, right: 200 },
  { path: 'c', left: 200, right: 300 }
]

describe('dropBefore', () => {
  it('lands before the first other tab whose middle is right of the pointer', () => {
    expect(dropBefore(boxes, 'c', 20)).toBe('a')
    expect(dropBefore(boxes, 'c', 120)).toBe('b')
    expect(dropBefore(boxes, 'a', 120)).toBe('b')
  })

  it('lands at the end past the last middle', () => {
    expect(dropBefore(boxes, 'a', 290)).toBeNull()
    expect(dropBefore(boxes, 'a', 400)).toBeNull()
  })

  it('never lands before the dragged tab itself', () => {
    expect(dropBefore(boxes, 'b', 120)).toBe('c')
  })
})

describe('movesTab', () => {
  const paths = ['a', 'b', 'c']
  it('is false for a drop where the tab already is', () => {
    expect(movesTab(paths, 'b', 'b')).toBe(false)
    expect(movesTab(paths, 'b', 'c')).toBe(false)
    expect(movesTab(paths, 'c', null)).toBe(false)
    expect(movesTab(paths, 'a', 'b')).toBe(false)
  })
  it('is true for a drop that changes the order', () => {
    expect(movesTab(paths, 'c', 'a')).toBe(true)
    expect(movesTab(paths, 'a', null)).toBe(true)
    expect(movesTab(paths, 'a', 'c')).toBe(true)
  })
  it('is false for a tab or target that is not there', () => {
    expect(movesTab(paths, 'x', 'a')).toBe(false)
    expect(movesTab(paths, 'a', 'x')).toBe(false)
  })
})

describe('keyMove', () => {
  const keys = (key: string, altKey = true, shiftKey = true) => ({ key, altKey, shiftKey })
  const paths = ['a', 'b', 'c']
  it('moves a tab one place left or right', () => {
    expect(keyMove(paths, 'b', keys('ArrowLeft'))).toEqual({ before: 'a' })
    expect(keyMove(paths, 'a', keys('ArrowRight'))).toEqual({ before: 'c' })
    expect(keyMove(paths, 'b', keys('ArrowRight'))).toEqual({ before: null })
  })
  it('does nothing at the ends, or for other keys', () => {
    expect(keyMove(paths, 'a', keys('ArrowLeft'))).toBeUndefined()
    expect(keyMove(paths, 'c', keys('ArrowRight'))).toBeUndefined()
    expect(keyMove(paths, 'b', keys('ArrowLeft', false, true))).toBeUndefined()
    expect(keyMove(paths, 'b', keys('ArrowLeft', true, false))).toBeUndefined()
    expect(keyMove(paths, 'b', keys('Enter'))).toBeUndefined()
  })
})
