import { describe, expect, it } from 'vitest'
import { PICKER_MARGIN, clampPickerLeft } from './thread-picker-position'

describe('clampPickerLeft', () => {
  it('keeps the trigger-aligned left edge when the panel fits (desktop)', () => {
    expect(clampPickerLeft(200, 360, 1280)).toBe(200)
  })

  it('pulls a panel that would run past the right edge back inside, with a margin', () => {
    // Phone: trigger in the middle of a 390 px header, panel 300 px wide.
    expect(clampPickerLeft(180, 300, 390)).toBe(390 - 300 - PICKER_MARGIN)
  })

  it('never goes left of the margin', () => {
    expect(clampPickerLeft(-30, 300, 1280)).toBe(PICKER_MARGIN)
  })

  it('pins to the left margin when the panel is as wide as the viewport', () => {
    expect(clampPickerLeft(100, 390, 390)).toBe(PICKER_MARGIN)
  })
})
