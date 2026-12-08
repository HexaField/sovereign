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

/** Whether the viewport is desktop-wide, following resizes (call inside a component). */
export function createDesktopLayout(): Accessor<boolean> {
  const hasWindow = typeof window !== 'undefined'
  const [desktop, setDesktop] = createSignal(hasWindow ? isDesktopWidth(window.innerWidth) : true)
  if (hasWindow && window.matchMedia) onCleanup(watchMedia(window.matchMedia(DESKTOP_QUERY), setDesktop))
  return desktop
}
