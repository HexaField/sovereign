import { describe, expect, it, vi } from 'vitest'
import {
  DESKTOP_MIN_PX,
  isDesktopWidth,
  watchDesktopLayout,
  watchMedia,
  type FullscreenDocLike,
  type MediaQueryLike
} from './media-query.js'

function fakeMql(matches: boolean) {
  const listeners = new Set<() => void>()
  const mql: MediaQueryLike & { set(m: boolean): void; listeners: Set<() => void> } = {
    matches,
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
    set(m) {
      mql.matches = m
      for (const fn of listeners) fn()
    },
    listeners
  }
  return mql
}

describe('media query', () => {
  it('splits at Tailwind md (768 px), as the md: classes do', () => {
    expect(DESKTOP_MIN_PX).toBe(768)
    expect(isDesktopWidth(767)).toBe(false)
    expect(isDesktopWidth(768)).toBe(true)
  })

  it('reports the current match at once and every change after, until stopped', () => {
    const mql = fakeMql(false)
    const seen = vi.fn()
    const stop = watchMedia(mql, seen)
    expect(seen).toHaveBeenLastCalledWith(false)
    mql.set(true)
    expect(seen).toHaveBeenLastCalledWith(true)
    stop()
    expect(mql.listeners.size).toBe(0)
    mql.set(false)
    expect(seen).toHaveBeenCalledTimes(2)
  })
})

function fakeDoc() {
  const listeners = new Set<() => void>()
  const doc: FullscreenDocLike & { setFullscreen(el: Element | null): void; listeners: Set<() => void> } = {
    fullscreenElement: null,
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
    setFullscreen(el) {
      doc.fullscreenElement = el
      for (const fn of listeners) fn()
    },
    listeners
  }
  return doc
}

describe('watchDesktopLayout', () => {
  const media = {} as Element

  it('follows the breakpoint when nothing is in full screen', () => {
    const mql = fakeMql(false)
    const seen = vi.fn()
    watchDesktopLayout(mql, fakeDoc(), seen)
    expect(seen).toHaveBeenLastCalledWith(false)
    mql.set(true)
    expect(seen).toHaveBeenLastCalledWith(true)
  })

  it('keeps the layout, and so the full screen element mounted, when a rotation crosses the breakpoint', () => {
    const mql = fakeMql(false)
    const doc = fakeDoc()
    const seen = vi.fn()
    watchDesktopLayout(mql, doc, seen)
    doc.setFullscreen(media)
    seen.mockClear()
    mql.set(true) // portrait to landscape
    mql.set(false) // and back
    mql.set(true)
    expect(seen).not.toHaveBeenCalled()
  })

  it('applies the latest match once full screen ends', () => {
    const mql = fakeMql(false)
    const doc = fakeDoc()
    const seen = vi.fn()
    watchDesktopLayout(mql, doc, seen)
    doc.setFullscreen(media)
    mql.set(true)
    doc.setFullscreen(null)
    expect(seen).toHaveBeenLastCalledWith(true)
  })

  it('stops following both the query and full screen', () => {
    const mql = fakeMql(false)
    const doc = fakeDoc()
    watchDesktopLayout(mql, doc, () => {})()
    expect(mql.listeners.size).toBe(0)
    expect(doc.listeners.size).toBe(0)
  })
})
