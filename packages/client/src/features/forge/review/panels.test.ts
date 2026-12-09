import { describe, expect, it } from 'vitest'
import { DEFAULT_PANELS, DIVIDER_PX, diffWidth, dragDiff, dragSteps, parsePanels, stepsWidth } from './panels.js'

describe('the step list', () => {
  it('follows the pointer between its minimum and what the rest needs', () => {
    expect(dragSteps(DEFAULT_PANELS, 420, 1400)).toEqual({ ...DEFAULT_PANELS, stepsPx: 420 })
    expect(dragSteps(DEFAULT_PANELS, 200, 1400).stepsPx).toBe(200)
    // It never takes the graph and the diff away.
    expect(dragSteps(DEFAULT_PANELS, 1300, 1400)).toEqual({ ...DEFAULT_PANELS, stepsPx: 1080 })
  })

  it('snaps shut below its minimum and keeps its last width', () => {
    const wide = dragSteps(DEFAULT_PANELS, 420, 1400)
    expect(dragSteps(wide, 199, 1400)).toEqual({ ...wide, stepsClosed: true })
    expect(dragSteps({ ...wide, stepsClosed: true }, 300, 1400)).toEqual({ ...wide, stepsPx: 300 })
  })

  it('fits a remembered width to a smaller window', () => {
    expect(stepsWidth(DEFAULT_PANELS, 1400)).toBe(340)
    expect(stepsWidth({ ...DEFAULT_PANELS, stepsPx: 900 }, 800)).toBe(480)
    expect(stepsWidth({ ...DEFAULT_PANELS, stepsPx: 900 }, 400)).toBe(200)
  })
})

describe('the graph and the diff pane', () => {
  const room = 1000

  it('gives the diff 55% of the room, at most 760 px, until the user sizes it', () => {
    expect(diffWidth(DEFAULT_PANELS, room)).toBeCloseTo(550)
    expect(diffWidth(DEFAULT_PANELS, 2000)).toBe(760)
  })

  it('follows the pointer between the two minimums', () => {
    const next = dragDiff(DEFAULT_PANELS, 400, room)
    expect(next).toEqual({ ...DEFAULT_PANELS, diff: 'split', diffPx: 400 })
    expect(diffWidth(next, room)).toBe(400)
  })

  it('snaps the diff shut to the right, keeping its width', () => {
    const sized = dragDiff(DEFAULT_PANELS, 400, room)
    expect(dragDiff(sized, 100, room)).toEqual({ ...sized, diff: 'ide' })
  })

  it('snaps the graph shut when the diff is dragged over it, keeping the width', () => {
    const sized = dragDiff(DEFAULT_PANELS, 400, room)
    expect(dragDiff(sized, 900, room)).toEqual({ ...sized, diff: 'chat' })
  })

  it('fits a remembered width to a smaller window', () => {
    expect(diffWidth({ ...DEFAULT_PANELS, diffPx: 900 }, room)).toBe(room - 280)
    expect(diffWidth({ ...DEFAULT_PANELS, diffPx: 100 }, room)).toBe(280)
  })

  it('has a divider that is as wide as the chat split one', () => {
    expect(DIVIDER_PX).toBe(4)
  })
})

describe('the remembered panels', () => {
  it('reads what was stored', () => {
    const stored = { stepsPx: 260, stepsClosed: true, diffPx: 500, diff: 'chat' }
    expect(parsePanels(JSON.stringify(stored))).toEqual(stored)
  })

  it('takes the default for what is missing or wrong', () => {
    expect(parsePanels(null)).toEqual(DEFAULT_PANELS)
    expect(parsePanels('not json')).toEqual(DEFAULT_PANELS)
    expect(parsePanels('null')).toEqual(DEFAULT_PANELS)
    expect(parsePanels('{"stepsPx":"wide","diff":"gone","diffPx":-4}')).toEqual(DEFAULT_PANELS)
  })
})
