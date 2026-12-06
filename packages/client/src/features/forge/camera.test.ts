import { describe, it, expect } from 'vitest'
import { cameraKey, loadCamera, saveCamera } from './camera.js'
import { MAX_SCALE } from './viewport.js'

function memoryStore() {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }
}

describe('camera', () => {
  it('keeps one camera per membrane and reads it back', () => {
    const s = memoryStore()
    saveCamera('alpha-team', { tx: 10.4, ty: -20.6, scale: 0.5 }, s)
    saveCamera('beta-team', { tx: 1, ty: 2, scale: 1 }, s)
    expect(loadCamera('alpha-team', s)).toEqual({ tx: 10, ty: -21, scale: 0.5 })
    expect(loadCamera('beta-team', s)).toEqual({ tx: 1, ty: 2, scale: 1 })
    expect(loadCamera('gamma', s)).toBeNull()
  })

  it('ignores a broken entry and clamps the zoom', () => {
    const s = memoryStore()
    s.m.set(cameraKey('a'), '{not json')
    s.m.set(cameraKey('b'), JSON.stringify({ tx: 1, ty: 'x', scale: 1 }))
    s.m.set(cameraKey('c'), JSON.stringify({ tx: 1, ty: 2, scale: 1e9 }))
    expect(loadCamera('a', s)).toBeNull()
    expect(loadCamera('b', s)).toBeNull()
    expect(loadCamera('c', s)?.scale).toBe(MAX_SCALE)
  })

  it('does nothing without a store, and survives a store that throws', () => {
    expect(loadCamera('a', undefined)).toBeNull()
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota')
      }
    }
    expect(() => saveCamera('a', { tx: 0, ty: 0, scale: 1 }, full)).not.toThrow()
  })
})
