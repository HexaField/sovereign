import { describe, it, expect } from 'vitest'
import { bandFill, CANVAS_STATES, KEY_ENTRIES, keyTint } from './canvas-key.js'
import { ATTENTION, STATE_COLORS } from './state-words.js'
import { AGENT_PULSE, CONFLICT_EDGE, PREREQUISITE_EDGE, REGION_TINTS } from './style.js'

describe('canvas key', () => {
  it('lists every state a card can show, with the colour of the shared state vocabulary', () => {
    const states = KEY_ENTRIES.filter((e) => e.group === 'States')
    expect(states.map((e) => e.color)).toEqual(CANVAS_STATES.map((w) => STATE_COLORS[w]))
    expect(CANVAS_STATES).not.toContain('Decision open')
  })

  it('lists the two outlines and the two lines the canvas draws, with the renderer’s colours', () => {
    const colorOf = (label: RegExp) => KEY_ENTRIES.find((e) => label.test(e.label))?.color
    expect(colorOf(/CI failed or changes requested/)).toBe(ATTENTION.color)
    expect(colorOf(/agents working/i)).toBe(AGENT_PULSE)
    expect(colorOf(/^prerequisite/i)).toBe(PREREQUISITE_EDGE.color)
    expect(colorOf(/before a prerequisite/i)).toBe(CONFLICT_EDGE.color)
    expect(KEY_ENTRIES.filter((e) => e.group === 'Lines')).toHaveLength(2)
    expect(KEY_ENTRIES.filter((e) => e.look === 'outline')).toHaveLength(3)
  })

  it('shows every milestone band tint, as the bands alternate on the canvas, and names Not scheduled', () => {
    const bands = KEY_ENTRIES.find((e) => /one band per milestone/i.test(e.label))!
    expect(bands.label).toMatch(/Not scheduled/)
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
