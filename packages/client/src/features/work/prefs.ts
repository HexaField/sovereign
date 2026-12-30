// What the Work view remembers across reloads, for every thread alike: the time horizon of the list, its sort, and
// whether its folded groups (Parked, Done) are open. The sort keeps the key the Work tab stored. The horizon and the
// folded groups moved from the Review view's `sovereign:review:*` keys to `sovereign:work:*`: a read falls back to the
// old key while the new one is unset, so a saved choice survives the rename.

import { createSignal, type Accessor } from 'solid-js'
import { FOLDED_GROUPS, HORIZONS, SORTS, type Horizon, type Sort } from './work-model.js'

export const HORIZON_KEY = 'sovereign:work:horizon'
export const LEGACY_HORIZON_KEY = 'sovereign:review:horizon'
export const SORT_KEY = 'sovereign.work.sort'
export const DEFAULT_HORIZON: Horizon = 'today'

/** `sovereign:work:<group>-open` */
export const groupOpenKey = (group: string): string => `sovereign:work:${group}-open`
/** The key the Review view stored a folded group under */
export const legacyGroupOpenKey = (group: string): string => `sovereign:review:${group}-open`

function read(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
  } catch {
    return null
  }
}

/** The value under `key`, else under the key it had before the rename. */
const readOr = (key: string, legacy: string): string | null => read(key) ?? read(legacy)

function write(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {
    /* storage full or blocked: the choice lasts until reload */
  }
}

/** The stored horizon; Today when nothing valid is stored. */
export const loadHorizon = (): Horizon => {
  const v = readOr(HORIZON_KEY, LEGACY_HORIZON_KEY)
  return HORIZONS.find((h) => h.id === v)?.id ?? DEFAULT_HORIZON
}

/** The stored sort; Priority when nothing valid is stored. */
export const loadSort = (): Sort => SORTS.find((s) => s.id === read(SORT_KEY))?.id ?? 'priority'

export interface WorkPrefs {
  horizon: Accessor<Horizon>
  setHorizon(h: Horizon): void
  sort: Accessor<Sort>
  setSort(s: Sort): void
  /** Whether a folded group (Parked, Done) is open; every other group is always open. */
  groupOpen(group: string): boolean
  setGroupOpen(group: string, open: boolean): void
}

/** Signals that start from storage and write each change back. */
export function createWorkPrefs(): WorkPrefs {
  const [horizon, setH] = createSignal<Horizon>(loadHorizon())
  const [sort, setS] = createSignal<Sort>(loadSort())
  const [open, setO] = createSignal<ReadonlySet<string>>(
    new Set([...FOLDED_GROUPS].filter((g) => readOr(groupOpenKey(g), legacyGroupOpenKey(g)) === 'true'))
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
export const workPrefs = createWorkPrefs()
