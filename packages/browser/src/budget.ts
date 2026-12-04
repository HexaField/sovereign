// Performance budgets: a pure function from a trace summary to violations.
// Budgets are on counts, which stay the same across machines and CPU speeds.

import type { BudgetViolation, PerfBudget, TraceInteraction, TraceSummary } from './types.js'

/** Interaction names in a summary are cut to this length. */
export const NAME_LIMIT = 40

export const clipName = (name: string): string =>
  name.length > NAME_LIMIT ? `${name.slice(0, NAME_LIMIT - 1)}…` : name

type Limit = Exclude<keyof PerfBudget, 'interaction'>

/** What each limit compares with. `undefined` means that the trace did not measure it. */
const ACTUAL: Record<Limit, (i: TraceInteraction) => number | undefined> = {
  maxElementsPerRecalc: (i) => i.maxElementsPerRecalc,
  maxElementsPerInputEvent: (i) => Math.round((i.totalElements / i.inputEvents) * 10) / 10,
  maxRecalcsPerFrame: (i) => i.maxRecalcsPerFrame,
  maxLayoutsPerFrame: (i) => i.maxLayoutsPerFrame,
  maxForcedLayouts: (i) => i.forcedLayouts,
  maxDomNodes: (i) => i.domNodes,
  maxDomNodeGrowth: (i) => i.domNodeGrowth
}

const isLimit = (key: string): key is Limit => Object.prototype.hasOwnProperty.call(ACTUAL, key)

/** Check budgets from a caller. An unknown key is an error: a typo must not pass. */
export function parseBudgets(raw: unknown): PerfBudget[] {
  if (!Array.isArray(raw)) throw new Error('browser: `budgets` must be an array')
  return raw.map((budget: unknown) => {
    const entry = budget as Record<string, unknown> | null
    if (!entry || typeof entry.interaction !== 'string' || !entry.interaction) {
      throw new Error('browser: each budget needs `interaction`, the name of a mark')
    }
    for (const [key, value] of Object.entries(entry)) {
      if (key === 'interaction') continue
      if (!isLimit(key)) {
        throw new Error(`browser: unknown budget "${key}"; use ${Object.keys(ACTUAL).join(', ')}`)
      }
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`browser: budget "${key}" must be a number`)
      }
    }
    return entry as unknown as PerfBudget
  })
}

/**
 * The budgets that `summary` does not meet. An interaction that is missing, or
 * recorded no input or no frames, fails: a test that does nothing must not pass.
 */
export function checkBudgets(
  summary: Pick<TraceSummary, 'interactions' | 'dataLoss'>,
  budgets: PerfBudget[]
): BudgetViolation[] {
  const violations: BudgetViolation[] = []
  for (const budget of parseBudgets(budgets)) {
    const name = clipName(budget.interaction)
    const fail = (key: string, reason: string) => violations.push({ interaction: name, budget: key, reason })
    const found = summary.interactions.find((i) => i.name === name)
    if (!found) {
      fail('interaction', 'the trace has no interaction with this name')
      continue
    }
    if (summary.dataLoss) fail('trace', 'the trace buffer filled, so counts are too low')
    if (found.inputEvents === 0) fail('input', 'recorded no input')
    if (found.frames === 0) fail('frames', 'recorded no frames')
    if (found.inputEvents === 0 || found.frames === 0) continue
    for (const [key, limit] of Object.entries(budget)) {
      if (!isLimit(key)) continue
      const actual = ACTUAL[key](found)
      if (actual === undefined) fail(key, 'not measured in this trace')
      else if (actual > (limit as number))
        violations.push({ interaction: name, budget: key, limit: limit as number, actual })
    }
  }
  return violations
}
