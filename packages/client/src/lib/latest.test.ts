import { describe, expect, it } from 'vitest'
import { createLatest } from './latest.js'

describe('createLatest', () => {
  it('lets only the newest request land, whatever order the responses come in', async () => {
    const latest = createLatest()
    const shown: string[] = []
    let releaseSlow!: () => void
    const slow = (async () => {
      const t = latest.begin()
      await new Promise<void>((r) => (releaseSlow = r))
      if (latest.isCurrent(t)) shown.push('slow (earlier)')
    })()
    const fast = (async () => {
      const t = latest.begin()
      await Promise.resolve()
      if (latest.isCurrent(t)) shown.push('fast (newer)')
    })()
    await fast
    releaseSlow()
    await slow
    expect(shown).toEqual(['fast (newer)'])
  })

  it('cancel makes every request in flight stale', () => {
    const latest = createLatest()
    const t = latest.begin()
    latest.cancel()
    expect(latest.isCurrent(t)).toBe(false)
  })

  it('aborts the signal of a superseded request', () => {
    const latest = createLatest()
    const first = latest.begin()
    const second = latest.begin()
    expect(first.signal.aborted).toBe(true)
    expect(second.signal.aborted).toBe(false)
    latest.cancel()
    expect(second.signal.aborted).toBe(true)
  })
})
