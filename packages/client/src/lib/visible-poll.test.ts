import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startVisiblePoll, type VisibilityDoc } from './visible-poll.js'

function fakeDoc(state: DocumentVisibilityState = 'visible') {
  const listeners = new Set<() => void>()
  const doc: VisibilityDoc & { set(s: DocumentVisibilityState): void; listeners: Set<() => void> } = {
    visibilityState: state,
    addEventListener: (_t, fn) => listeners.add(fn as () => void),
    removeEventListener: (_t, fn) => listeners.delete(fn as () => void),
    set(s) {
      doc.visibilityState = s
      for (const fn of listeners) fn()
    },
    listeners
  }
  return doc
}

describe('startVisiblePoll', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('polls on the interval while the tab is visible', () => {
    const fn = vi.fn()
    const stop = startVisiblePoll(fn, 1000, { doc: fakeDoc() })
    vi.advanceTimersByTime(3000)
    expect(fn).toHaveBeenCalledTimes(3)
    stop()
  })

  it('skips polls while hidden and catches up once when shown again', () => {
    const fn = vi.fn()
    const doc = fakeDoc()
    const stop = startVisiblePoll(fn, 1000, { doc })
    doc.set('hidden')
    vi.advanceTimersByTime(5000)
    expect(fn).not.toHaveBeenCalled()
    doc.set('visible')
    expect(fn).toHaveBeenCalledTimes(1)
    stop()
  })

  it('runs at once with immediate, and stop removes the timer and the listener', () => {
    const fn = vi.fn()
    const doc = fakeDoc()
    const stop = startVisiblePoll(fn, 1000, { doc, immediate: true })
    expect(fn).toHaveBeenCalledTimes(1)
    stop()
    vi.advanceTimersByTime(5000)
    doc.set('visible')
    expect(fn).toHaveBeenCalledTimes(1)
    expect(doc.listeners.size).toBe(0)
  })

  it('does not run the immediate poll in a hidden tab', () => {
    const fn = vi.fn()
    const stop = startVisiblePoll(fn, 1000, { doc: fakeDoc('hidden'), immediate: true })
    expect(fn).not.toHaveBeenCalled()
    stop()
  })
})
