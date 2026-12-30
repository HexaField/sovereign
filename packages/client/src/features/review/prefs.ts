// What the Work view remembers across reloads, for every thread alike: the time horizon of the list, its sort, and
// whether its folded groups (Parked, Done) are open. The keys are the ones the Review view and the Work tab stored.

import { createSignal, type Accessor } from 'solid-js'
import { FOLDED_GROUPS, HORIZONS, SORTS, type Horizon, type Sort } from './review-model.js'

export const HORIZON_KEY = 'sovereign:review:horizon'
export const PARKED_KEY = 'sovereign:review:parked-open'
export const SORT_KEY = 'sovereign.work.sort'
export const DEFAULT_HORIZON: Horizon = 'today'

/** `sovereign:review:<group>-open`: Parked keeps the key it had. */
export const groupOpenKey = (group: string): string => `sovereign:review:${group}-open`

function read(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {
    /* storage full or blocked: the choice lasts until reload */
  }
}

/** The stored horizon; Today when nothing valid is stored. */
export const loadHorizon = (): Horizon => {
  const v = read(HORIZON_KEY)
  return HORIZONS.find((h) => h.id === v)?.id ?? DEFAULT_HORIZON
}

/** The stored sort; Priority when nothing valid is stored. */
export const loadSort = (): Sort => SORTS.find((s) => s.id === read(SORT_KEY))?.id ?? 'priority'

export interface ReviewPrefs {
  horizon: Accessor<Horizon>
  setHorizon(h: Horizon): void
  sort: Accessor<Sort>
  setSort(s: Sort): void
  /** Whether a folded group (Parked, Done) is open; every other group is always open. */
  groupOpen(group: string): boolean
  setGroupOpen(group: string, open: boolean): void
}

/** Signals that start from storage and write each change back. */
export function createReviewPrefs(): ReviewPrefs {
  const [horizon, setH] = createSignal<Horizon>(loadHorizon())
  const [sort, setS] = createSignal<Sort>(loadSort())
  const [open, setO] = createSignal<ReadonlySet<string>>(
    new Set([...FOLDED_GROUPS].filter((g) => read(groupOpenKey(g)) === 'true'))
  )
  return {
    horizon,
    setHorizon(h) {
      setH(h)
      write(HORIZON_KEY, h)
    },
    sort,
    setSort(s) {
      setS(s)
      write(SORT_KEY, s)
    },
    groupOpen: (group) => !FOLDED_GROUPS.has(group) || open().has(group),
    setGroupOpen(group, isOpen) {
      const next = new Set(open())
      if (isOpen) next.add(group)
      else next.delete(group)
      setO(next)
      write(groupOpenKey(group), String(isOpen))
    }
  }
}

/** The view's prefs: read from storage once, when the module loads. */
export const reviewPrefs = createReviewPrefs()
