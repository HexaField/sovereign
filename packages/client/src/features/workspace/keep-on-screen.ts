/** Space between a dropdown and the window edge, in px. */
const EDGE = 12

/**
 * Move a `left: 0` dropdown to the left when it passes the right edge of the
 * window. A dropdown that opens under a header control starts part way across a
 * phone screen, so its own max width does not keep it visible.
 */
export function keepOnScreen(el: HTMLElement): void {
  // Measure from its own place, not from an earlier move.
  el.style.left = ''
  const { left, right } = el.getBoundingClientRect()
  const over = Math.min(right - (window.innerWidth - EDGE), left - EDGE)
  if (over > 0) el.style.left = `${-over}px`
}
