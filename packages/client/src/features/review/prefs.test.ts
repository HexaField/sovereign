import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createReviewPrefs, groupOpenKey, HORIZON_KEY, loadHorizon, loadSort, PARKED_KEY, SORT_KEY } from './prefs.js'

function stubStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial))
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v)
  })
  return data
}

beforeEach(() => vi.unstubAllGlobals())

describe('review prefs', () => {
  it('starts on Today, by priority, with Parked and Done closed and the other groups open', () => {
    stubStorage()
    const p = createReviewPrefs()
    expect(p.horizon()).toBe('today')
    expect(p.sort()).toBe('priority')
    expect(p.groupOpen('parked')).toBe(false)
    expect(p.groupOpen('done')).toBe(false)
    expect(p.groupOpen('needs-you')).toBe(true)
    expect(p.groupOpen('all')).toBe(true)
  })

  it('stores the horizon, the sort and the folded groups, and a new session reads them back', () => {
    const data = stubStorage()
    const p = createReviewPrefs()
    p.setHorizon('month')
    p.setSort('own')
    p.setGroupOpen('parked', true)
    p.setGroupOpen('done', true)
    expect(data.get(HORIZON_KEY)).toBe('month')
    expect(data.get(SORT_KEY)).toBe('own')
    // Parked keeps the key the Review view stored
    expect(groupOpenKey('parked')).toBe(PARKED_KEY)
    expect(data.get(PARKED_KEY)).toBe('true')
    const again = createReviewPrefs()
    expect(again.horizon()).toBe('month')
    expect(again.sort()).toBe('own')
    expect(again.groupOpen('parked')).toBe(true)
    expect(again.groupOpen('done')).toBe(true)
    again.setGroupOpen('parked', false)
    expect(createReviewPrefs().groupOpen('parked')).toBe(false)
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
    const p = createReviewPrefs()
    p.setHorizon('week')
    p.setGroupOpen('done', true)
    expect(p.horizon()).toBe('week')
    expect(p.groupOpen('done')).toBe(true)
  })
})
