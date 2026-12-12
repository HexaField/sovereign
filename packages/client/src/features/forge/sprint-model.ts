// Sprint names and choices — pure. A sprint is the Monday of its week (`sprintOf` in `@sovereign/core/forge`); the
// user's calendar decides which one is "this sprint".

import { CURRENT_SPRINT, sprintOf } from '@sovereign/core/forge'

const WEEK_MS = 7 * 86_400_000
const addWeeks = (sprint: string, weeks: number): string =>
  new Date(Date.parse(`${sprint}T00:00:00Z`) + weeks * WEEK_MS).toISOString().slice(0, 10)
const RELATIVE: Record<number, string> = { [-1]: 'Last sprint', 0: 'This sprint', 1: 'Next sprint' }

/** "This sprint · 14 Dec", "Next sprint · 21 Dec", "Last sprint · 7 Dec", else "Sprint of 28 Dec". */
export function sprintLabel(sprint: string, now: number): string {
  const day = new Date(`${sprint}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC'
  })
  const weeks = Math.round((Date.parse(sprint) - Date.parse(sprintOf(now))) / WEEK_MS)
  return RELATIVE[weeks] ? `${RELATIVE[weeks]} · ${day}` : `Sprint of ${day}`
}

/** The sprint a filter value stands for: `CURRENT_SPRINT` is the one of `now`. */
export const resolveSprint = (value: string, now: number): string => (value === CURRENT_SPRINT ? sprintOf(now) : value)

/** The node card's choices: last sprint to four ahead, and the node's own sprint when it lies outside them. */
export function sprintChoices(value: string | undefined, now: number): Array<{ value: string; label: string }> {
  const current = sprintOf(now)
  const weeks = [-1, 0, 1, 2, 3, 4].map((w) => addWeeks(current, w))
  if (value && !weeks.includes(value)) weeks.push(value)
  return weeks.sort().map((s) => ({ value: s, label: sprintLabel(s, now) }))
}
