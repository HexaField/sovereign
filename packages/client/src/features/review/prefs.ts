// What the Review view remembers across reloads, for every thread alike: the time horizon of the PR list and whether
// its Parked group is open.

import { createSignal, type Accessor } from 'solid-js'
import { HORIZONS, type Horizon } from './review-model.js'

export const HORIZON_KEY = 'sovereign:review:horizon'
export const PARKED_KEY = 'sovereign:review:parked-open'
export const DEFAULT_HORIZON: Horizon = 'today'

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

export const loadParkedOpen = (): boolean => read(PARKED_KEY) === 'true'

export interface ReviewPrefs {
  horizon: Accessor<Horizon>
  setHorizon(h: Horizon): void
  parkedOpen: Accessor<boolean>
  setParkedOpen(open: boolean): void
}

/** Signals that start from storage and write each change back. */
export function createReviewPrefs(): ReviewPrefs {
  const [horizon, setH] = createSignal<Horizon>(loadHorizon())
  const [parkedOpen, setP] = createSignal(loadParkedOpen())
  return {
    horizon,
    setHorizon(h) {
      setH(h)
      write(HORIZON_KEY, h)
    },
    parkedOpen,
    setParkedOpen(open) {
      setP(open)
      write(PARKED_KEY, String(open))
    }
  }
}

/** The view's prefs: read from storage once, when the module loads. */
export const reviewPrefs = createReviewPrefs()
