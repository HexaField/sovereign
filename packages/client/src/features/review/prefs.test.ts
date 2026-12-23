import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createReviewPrefs, HORIZON_KEY, loadHorizon, PARKED_KEY } from './prefs.js'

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
  it('starts on Today with Parked closed', () => {
    stubStorage()
    const p = createReviewPrefs()
    expect(p.horizon()).toBe('today')
    expect(p.parkedOpen()).toBe(false)
  })

  it('stores the horizon and the Parked choice, and a new session reads them back', () => {
    const data = stubStorage()
    const p = createReviewPrefs()
    p.setHorizon('month')
    p.setParkedOpen(true)
    expect(data.get(HORIZON_KEY)).toBe('month')
    expect(data.get(PARKED_KEY)).toBe('true')
    const again = createReviewPrefs()
    expect(again.horizon()).toBe('month')
    expect(again.parkedOpen()).toBe(true)
    again.setParkedOpen(false)
    expect(createReviewPrefs().parkedOpen()).toBe(false)
  })

  it('falls back to Today on a value it does not know', () => {
    stubStorage({ [HORIZON_KEY]: 'forever' })
    expect(loadHorizon()).toBe('today')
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
    expect(p.horizon()).toBe('week')
  })
})
