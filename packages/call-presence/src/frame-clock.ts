/**
 * A fixed-rate frame clock on a monotonic clock. Frame `n` is due at `t0 + n * 1000/fps`; a late tick takes
 * the frame whose slot it is in and counts the missed ones as skipped, never bunching frames up. The clock
 * fires whether or not anything changed, so a still page still sends frames.
 */

export interface FrameClock {
  /** Stop the clock; returns how many frames it fired and how many slots it had to skip. */
  stop(): { frames: number; skipped: number }
}

export function startFrameClock(opts: { fps: number; onFrame: (n: number) => void; now?: () => number }): FrameClock {
  const now = opts.now ?? (() => performance.now())
  const period = 1000 / opts.fps
  const t0 = now()
  let next = 0
  let frames = 0
  let skipped = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const tick = (): void => {
    if (stopped) return
    const t = now()
    const due = t0 + next * period
    if (t < due) {
      timer = setTimeout(tick, Math.max(0, due - t - 1))
      return
    }
    const slot = Math.floor((t - t0) / period)
    if (slot > next) {
      skipped += slot - next
      next = slot
    }
    try {
      opts.onFrame(next)
    } catch (e) {
      console.error('frame clock: onFrame threw', e)
    }
    frames++
    next++
    timer = setTimeout(tick, 0)
  }
  tick()
  return {
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      return { frames, skipped }
    }
  }
}
