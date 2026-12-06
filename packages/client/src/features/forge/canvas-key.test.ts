import { describe, it, expect } from 'vitest'
import { KEY_ENTRIES } from './canvas-key.js'
import { CONFLICT_EDGE, NEEDED_SOONER, OUTSIDE_CARD, STATE_COLORS } from './style.js'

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

  it('has no two entries with the same label', () => {
    const labels = KEY_ENTRIES.map((e) => e.label)
    expect(new Set(labels).size).toBe(labels.length)
  })
})
