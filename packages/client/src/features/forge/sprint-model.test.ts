import { describe, expect, it } from 'vitest'
import { CURRENT_SPRINT } from '@sovereign/core/forge'
import { resolveSprint, sprintChoices, sprintLabel } from './sprint-model.js'

// Wednesday 16 Dec 2026, noon local: its sprint is Monday 14 Dec.
const NOW = new Date(2026, 11, 16, 12, 0).getTime()

describe('sprint names', () => {
  it('names the sprints near today by their place, the rest by their Monday', () => {
    expect(sprintLabel('2026-12-14', NOW)).toBe('This sprint · 14 Dec')
    expect(sprintLabel('2026-12-21', NOW)).toBe('Next sprint · 21 Dec')
    expect(sprintLabel('2026-12-07', NOW)).toBe('Last sprint · 7 Dec')
    expect(sprintLabel('2026-12-28', NOW)).toBe('Sprint of 28 Dec')
    expect(sprintLabel('2026-11-30', NOW)).toBe('Sprint of 30 Nov')
  })

  it('reads the current-sprint filter value as the sprint of now, and a date as itself', () => {
    expect(resolveSprint(CURRENT_SPRINT, NOW)).toBe('2026-12-14')
    expect(resolveSprint('2026-12-21', NOW)).toBe('2026-12-21')
  })

  it("offers last sprint to four ahead in date order, plus the node's own when it lies outside", () => {
    expect(sprintChoices(undefined, NOW).map((c) => c.value)).toEqual([
      '2026-12-07',
      '2026-12-14',
      '2026-12-21',
      '2026-12-28',
      '2027-01-04',
      '2027-01-11'
    ])
    expect(sprintChoices('2026-11-02', NOW)[0]).toEqual({ value: '2026-11-02', label: 'Sprint of 2 Nov' })
    expect(sprintChoices('2026-12-21', NOW)).toHaveLength(6)
  })
})
