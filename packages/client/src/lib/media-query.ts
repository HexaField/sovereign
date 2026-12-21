// A viewport media query as a signal, so a view mounts one layout instead of rendering both and hiding one with
// CSS (both would mount their panels, and both panels would fetch and poll).

import { createSignal, onCleanup, type Accessor } from 'solid-js'

/** Tailwind's `md` breakpoint: the desktop workspace layout from this width up. */
export const DESKTOP_MIN_PX = 768
export const DESKTOP_QUERY = `(min-width: ${DESKTOP_MIN_PX}px)`

/** Pure: does a viewport this wide get the desktop layout? */
export const isDesktopWidth = (width: number): boolean => width >= DESKTOP_MIN_PX

export interface MediaQueryLike {
  matches: boolean
  addEventListener(type: 'change', fn: () => void): void
  removeEventListener(type: 'change', fn: () => void): void
}

/** Calls `onMatch` with the current match and on every change. Returns stop. */
export function watchMedia(mql: MediaQueryLike, onMatch: (matches: boolean) => void): () => void {
  const update = () => onMatch(mql.matches)
  update()
  mql.addEventListener('change', update)
  return () => mql.removeEventListener('change', update)
}

/** The slice of `document` the layout follows: which element is in full screen, and when that changes. */
export interface FullscreenDocLike {
  fullscreenElement: Element | null
  addEventListener(type: 'fullscreenchange', fn: () => void): void
  removeEventListener(type: 'fullscreenchange', fn: () => void): void
}

/**
 * Calls `onLayout` with the desktop match, except while an element is in full screen: a rotation then crosses the
 * breakpoint, the view would swap its phone and desktop layouts, and removing the full screen element from the DOM
 * ends full screen. The latest match is held back and applied when full screen ends. Returns stop.
 */
export function watchDesktopLayout(
  mql: MediaQueryLike,
  doc: FullscreenDocLike,
  onLayout: (desktop: boolean) => void
): () => void {
  let latest = mql.matches
  const apply = () => {
    if (!doc.fullscreenElement) onLayout(latest)
  }
  const stop = watchMedia(mql, (matches) => {
    latest = matches
    apply()
  })
  doc.addEventListener('fullscreenchange', apply)
  return () => {
    stop()
    doc.removeEventListener('fullscreenchange', apply)
  }
}

/** Whether the viewport is desktop-wide, following resizes, and frozen while full screen is on (call inside a component). */
export function createDesktopLayout(): Accessor<boolean> {
  const hasWindow = typeof window !== 'undefined'
  const [desktop, setDesktop] = createSignal(hasWindow ? isDesktopWidth(window.innerWidth) : true)
  if (hasWindow && window.matchMedia) {
    onCleanup(watchDesktopLayout(window.matchMedia(DESKTOP_QUERY), document, setDesktop))
  }
  return desktop
}
