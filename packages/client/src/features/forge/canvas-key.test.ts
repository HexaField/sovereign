import { describe, it, expect } from 'vitest'
import { bandFill, KEY_ENTRIES, keyTint } from './canvas-key.js'
import { CONFLICT_EDGE, NEEDED_SOONER, OUTSIDE_CARD, REGION_TINTS, STATE_COLORS } from './style.js'

describe('canvas key', () => {
  it('lists every card state with the colour the canvas fills it with', () => {
    const states = KEY_ENTRIES.filter((e) => e.group === 'States')
    expect(states.map((e) => e.color).sort()).toEqual(Object.values(STATE_COLORS).sort())
  })

  it('explains the direction marks with the renderer’s own colours', () => {
    const colorOf = (label: RegExp) => KEY_ENTRIES.find((e) => label.test(e.label))?.color
    expect(colorOf(/before a prerequisite/i)).toBe(CONFLICT_EDGE.color)
    expect(colorOf(/outside its milestone/i)).toBe(OUTSIDE_CARD.color)
    expect(colorOf(/needed sooner/i)).toBe(NEEDED_SOONER)
  })

  it('shows every milestone band tint, as the bands alternate on the canvas', () => {
    const bands = KEY_ENTRIES.find((e) => /one band per milestone/i.test(e.label))!
    expect(REGION_TINTS.length).toBeGreaterThan(1)
    expect(bands.colors).toEqual(REGION_TINTS.map(keyTint))
    const fill = bandFill(bands)
    for (const c of bands.colors!) expect(fill).toContain(c)
    expect(fill).toContain('transparent')
  })

  it('draws a one-tint band swatch as its plain colour', () => {
    expect(bandFill({ color: 'red' })).toBe('red')
    expect(keyTint('rgba(1,2,3,0.05)')).toBe('rgba(1,2,3,0.3)')
  })

  it('has no two entries with the same label', () => {
    const labels = KEY_ENTRIES.map((e) => e.label)
    expect(new Set(labels).size).toBe(labels.length)
  })
})
