import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createWorkPrefs,
  groupOpenKey,
  HORIZON_KEY,
  legacyGroupOpenKey,
  LEGACY_HORIZON_KEY,
  loadHorizon,
  loadSort,
  SORT_KEY
} from './prefs.js'

function stubStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v)
  })
  return data
}

beforeEach(() => vi.unstubAllGlobals())

describe('work prefs', () => {
  it('starts on Today, by priority, with Parked and Done closed and the other groups open', () => {
    stubStorage()
    const p = createWorkPrefs()
    expect(p.horizon()).toBe('today')
    expect(p.sort()).toBe('priority')
    expect(p.groupOpen('parked')).toBe(false)
    expect(p.groupOpen('done')).toBe(false)
    expect(p.groupOpen('needs-you')).toBe(true)
    expect(p.groupOpen('all')).toBe(true)
  })

  it('stores the horizon, the sort and the folded groups, and a new session reads them back', () => {
    const data = stubStorage()
    const p = createWorkPrefs()
    p.setHorizon('month')
    p.setSort('own')
    p.setGroupOpen('parked', true)
    p.setGroupOpen('done', true)
    expect(data.get(HORIZON_KEY)).toBe('month')
    expect(data.get(SORT_KEY)).toBe('own')
    expect(data.get(groupOpenKey('parked'))).toBe('true')
    expect(data.get('sovereign:work:done-open')).toBe('true')
    const again = createWorkPrefs()
    expect(again.horizon()).toBe('month')
    expect(again.sort()).toBe('own')
    expect(again.groupOpen('parked')).toBe(true)
    expect(again.groupOpen('done')).toBe(true)
    again.setGroupOpen('parked', false)
    expect(createWorkPrefs().groupOpen('parked')).toBe(false)
  })

  it('reads the horizon and the folded groups the Review view stored, until a new choice is stored', () => {
    const data = stubStorage({
      [LEGACY_HORIZON_KEY]: 'week',
      [legacyGroupOpenKey('parked')]: 'true',
      [legacyGroupOpenKey('done')]: 'true'
    })
    expect(LEGACY_HORIZON_KEY).toBe('sovereign:review:horizon')
    expect(legacyGroupOpenKey('parked')).toBe('sovereign:review:parked-open')
    const p = createWorkPrefs()
    expect(p.horizon()).toBe('week')
    expect(p.groupOpen('parked')).toBe(true)
    expect(p.groupOpen('done')).toBe(true)
    p.setHorizon('all')
    p.setGroupOpen('done', false)
    expect(data.get(HORIZON_KEY)).toBe('all')
    const again = createWorkPrefs()
    expect(again.horizon()).toBe('all')
    expect(again.groupOpen('done')).toBe(false)
    expect(again.groupOpen('parked')).toBe(true)
  })

  it('reads the sort the Work tab stored', () => {
    stubStorage({ 'sovereign.work.sort': 'activity' })
    expect(loadSort()).toBe('activity')
  })

  it('falls back to Today and Priority on a value it does not know', () => {
    stubStorage({ [HORIZON_KEY]: 'forever', [SORT_KEY]: 'random' })
    expect(loadHorizon()).toBe('today')
    expect(loadSort()).toBe('priority')
  })

  it('works when storage throws', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      }
    })
    const p = createWorkPrefs()
    p.setHorizon('week')
    p.setGroupOpen('done', true)
    expect(p.horizon()).toBe('week')
    expect(p.groupOpen('done')).toBe(true)
  })
})
