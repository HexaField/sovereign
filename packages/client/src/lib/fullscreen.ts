// Full screen for an image or a video: the Fullscreen API on the element that holds the media (a dark
// background, the media fitted to the screen: `.media-fs` in app.css). Esc leaves it.

type WebkitVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void }

/** Whether this browser can put `el` in full screen (an iPhone can only do it for a video element). */
export function canFullscreen(el: HTMLElement): boolean {
  return typeof el.requestFullscreen === 'function' || !!el.querySelector('video')
}

/** The element on screen in full screen, or null. */
export const fullscreenElement = (): Element | null => document.fullscreenElement ?? null

/** Enter full screen with `el`, or leave it when `el` is already the full screen element. */
export async function toggleFullscreen(el: HTMLElement): Promise<void> {
  try {
    if (document.fullscreenElement === el) {
      await document.exitFullscreen()
    } else if (typeof el.requestFullscreen === 'function') {
      await el.requestFullscreen()
    } else {
      // Mobile Safari on a phone: only the video element itself can go full screen.
      ;(el.querySelector('video') as WebkitVideo | null)?.webkitEnterFullscreen?.()
    }
  } catch {
    // Refused (no user gesture, or a policy): the media stays where it is.
  }
}

/** Call `onChange` whenever full screen starts or ends. Returns the undo. */
export function onFullscreenChange(onChange: () => void): () => void {
  document.addEventListener('fullscreenchange', onChange)
  return () => document.removeEventListener('fullscreenchange', onChange)
}
