import { describe, expect, it } from 'vitest'
import { isSprint, sprintOf } from './forge.js'

describe('sprints', () => {
  it('a sprint is a real ISO date on a Monday', () => {
    expect(isSprint('2026-12-14')).toBe(true)
    expect(isSprint('2026-12-15')).toBe(false) // a Tuesday
    expect(isSprint('2026-02-30')).toBe(false) // no such day
    expect(isSprint('2026-12-14T00:00:00Z')).toBe(false)
    expect(isSprint('14/12/2026')).toBe(false)
    expect(isSprint(20261214)).toBe(false)
    expect(isSprint(null)).toBe(false)
  })

  it("names a day's sprint by the local calendar: Monday to Sunday is one sprint", () => {
    expect(sprintOf(new Date(2026, 11, 14, 0, 0))).toBe('2026-12-14')
    expect(sprintOf(new Date(2026, 11, 16, 12, 0))).toBe('2026-12-14')
    expect(sprintOf(new Date(2026, 11, 20, 23, 59))).toBe('2026-12-14')
    expect(sprintOf(new Date(2026, 11, 21, 0, 0))).toBe('2026-12-21')
    // Across a month and a year
    expect(sprintOf(new Date(2027, 0, 1))).toBe('2026-12-28')
  })
})
