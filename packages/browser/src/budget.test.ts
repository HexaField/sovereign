import { describe, it, expect } from 'vitest'
import { checkBudgets, clipName, parseBudgets } from './budget.js'
import type { TraceInteraction } from './types.js'

const interaction = (more: Partial<TraceInteraction> = {}): TraceInteraction => ({
  name: 'hover',
  inputEvents: 10,
  frames: 8,
  styleRecalcs: 8,
  maxElementsPerRecalc: 12,
  totalElements: 55,
  maxRecalcsPerFrame: 1,
  maxLayoutsPerFrame: 2,
  layouts: 4,
  forcedLayouts: 1,
  styleMs: 3,
  domNodes: 900,
  domNodeGrowth: 40,
  ...more
})

const all = {
  interaction: 'hover',
  maxElementsPerRecalc: 12,
  maxElementsPerInputEvent: 5.5,
  maxRecalcsPerFrame: 1,
  maxLayoutsPerFrame: 2,
  maxForcedLayouts: 1,
  maxDomNodes: 900,
  maxDomNodeGrowth: 40
}

describe('checkBudgets', () => {
  it('passes when every count is at its limit', () => {
    expect(checkBudgets({ interactions: [interaction()] }, [all])).toEqual([])
  })

  it('reports each count above its limit, per recalc, input event and frame', () => {
    const tight = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, typeof v === 'number' ? v - 0.5 : v]))
    expect(checkBudgets({ interactions: [interaction()] }, [tight as never]).map((v) => [v.budget, v.actual])).toEqual([
      ['maxElementsPerRecalc', 12],
      ['maxElementsPerInputEvent', 5.5],
      ['maxRecalcsPerFrame', 1],
      ['maxLayoutsPerFrame', 2],
      ['maxForcedLayouts', 1],
      ['maxDomNodes', 900],
      ['maxDomNodeGrowth', 40]
    ])
  })

  it('does not fail on totals that grow with the length of the interaction', () => {
    const long = interaction({ inputEvents: 1000, frames: 800, styleRecalcs: 800, totalElements: 5500 })
    expect(checkBudgets({ interactions: [long] }, [all])).toEqual([])
  })

  it('fails an interaction that recorded no input or no frames, without count checks', () => {
    const limits = [{ interaction: 'hover', maxElementsPerRecalc: 1 }]
    expect(checkBudgets({ interactions: [interaction({ inputEvents: 0 })] }, limits)).toEqual([
      { interaction: 'hover', budget: 'input', reason: 'recorded no input' }
    ])
    expect(checkBudgets({ interactions: [interaction({ frames: 0 })] }, limits)).toEqual([
      { interaction: 'hover', budget: 'frames', reason: 'recorded no frames' }
    ])
  })

  it('fails a missing interaction, a count that was not measured and a trace with data loss', () => {
    const saved = interaction({ domNodes: undefined })
    expect(
      checkBudgets({ interactions: [saved], dataLoss: true }, [
        { interaction: 'open', maxForcedLayouts: 0 },
        { interaction: 'hover', maxDomNodes: 1 }
      ]).map((v) => [v.interaction, v.budget])
    ).toEqual([
      ['open', 'interaction'],
      ['hover', 'trace'],
      ['hover', 'maxDomNodes']
    ])
  })

  it('finds a long mark name that the summary cut', () => {
    const name = 'x'.repeat(60)
    expect(checkBudgets({ interactions: [interaction({ name: clipName(name) })] }, [{ interaction: name }])).toEqual([])
  })
})

describe('parseBudgets', () => {
  it('refuses what is not a list of known number limits', () => {
    expect(() => parseBudgets({})).toThrow(/array/)
    expect(() => parseBudgets([{ maxForcedLayouts: 1 }])).toThrow(/interaction/)
    expect(() => parseBudgets([{ interaction: 'a', maxLayouts: 1 }])).toThrow(/unknown budget "maxLayouts"/)
    expect(() => parseBudgets([{ interaction: 'a', toString: 1 }])).toThrow(/unknown budget/)
    expect(() => parseBudgets([{ interaction: 'a', maxForcedLayouts: '1' }])).toThrow(/must be a number/)
  })
})
