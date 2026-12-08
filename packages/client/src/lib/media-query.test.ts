import { describe, expect, it, vi } from 'vitest'
import { DESKTOP_MIN_PX, isDesktopWidth, watchMedia, type MediaQueryLike } from './media-query.js'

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
