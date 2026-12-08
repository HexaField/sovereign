import { describe, expect, it } from 'vitest'
import {
  DESKTOP_SNAP,
  PHONE_SNAP,
  TOGGLE_LABEL,
  edgeTabShows,
  fitChat,
  handleRoom,
  snapSplit,
  snapZone,
  storedSplit,
  toggledSplit
} from './split.js'

describe('snapZone', () => {
  it('is a fifth of the container between the bounds', () => {
    expect(snapZone(1400, DESKTOP_SNAP)).toBe(280)
    expect(snapZone(1100, PHONE_SNAP)).toBe(220)
  })

  it('stays within the bounds in a narrow or wide container', () => {
    expect(snapZone(800, DESKTOP_SNAP)).toBe(240)
    expect(snapZone(3000, DESKTOP_SNAP)).toBe(320)
    expect(snapZone(500, PHONE_SNAP)).toBe(200)
    expect(snapZone(1500, PHONE_SNAP)).toBe(240)
  })
})

describe('snapSplit', () => {
  // A 1400 px container: zones of 280 px at each end. The chat is on the right (below on the phone), so its
  // size is the far edge minus the pointer.
  const container = 1400
  const at = (pointer: number) => snapSplit(container - pointer, container, DESKTOP_SNAP)

  it('follows the pointer between the zones', () => {
    expect(at(1000)).toEqual({ state: 'split', chatPx: 400 })
    expect(at(700)).toEqual({ state: 'split', chatPx: 700 })
  })

  it('lets the split go far past the old 600 px cap', () => {
    expect(at(300)).toEqual({ state: 'split', chatPx: 1100 })
  })

  it('rests with the chat closed near the right edge, including past it', () => {
    expect(at(1121)).toEqual({ state: 'ide', chatPx: 0 })
    expect(at(1400)).toEqual({ state: 'ide', chatPx: 0 })
    expect(at(1500)).toEqual({ state: 'ide', chatPx: 0 })
  })

  it('rests with the workspace closed near the left edge, including past it', () => {
    expect(at(279)).toEqual({ state: 'chat', chatPx: container })
    expect(at(0)).toEqual({ state: 'chat', chatPx: container })
    expect(at(-40)).toEqual({ state: 'chat', chatPx: container })
  })

  it('still splits exactly on a zone boundary', () => {
    expect(at(1120)).toEqual({ state: 'split', chatPx: 280 })
    expect(at(280)).toEqual({ state: 'split', chatPx: 1120 })
  })

  it('has all three resting states on a phone', () => {
    const height = 760
    expect(snapSplit(100, height, PHONE_SNAP).state).toBe('ide')
    expect(snapSplit(380, height, PHONE_SNAP)).toEqual({ state: 'split', chatPx: 380 })
    expect(snapSplit(700, height, PHONE_SNAP).state).toBe('chat')
  })
})

describe('fitChat', () => {
  it('keeps a remembered size that fits', () => {
    expect(fitChat(500, 1400, DESKTOP_SNAP)).toBe(500)
  })

  it('leaves the workspace its zone when the window is narrower than before', () => {
    // 900 px was saved in a wide window; at 1000 px the zones are 240 px.
    expect(fitChat(900, 1000, DESKTOP_SNAP)).toBe(760)
  })

  it('never gives the chat less than its zone', () => {
    expect(fitChat(100, 1400, DESKTOP_SNAP)).toBe(280)
  })

  it('leaves the focused chat input room when the phone keyboard opens', () => {
    // The chat was 226 px of 759; with the keyboard open 395 px remain, and the same ratio gives 118 px.
    // The input is about 180 px tall while focused.
    expect(fitChat((226 / 759) * 395, 395, PHONE_SNAP)).toBe(200)
  })

  it('serves the chat first, then the workspace, when both zones do not fit', () => {
    expect(fitChat(360, 400, DESKTOP_SNAP)).toBe(240)
    expect(fitChat(360, 200, DESKTOP_SNAP)).toBe(200)
    expect(fitChat(360, 0, DESKTOP_SNAP)).toBe(0)
  })
})

describe('the toggle', () => {
  it('maps the split to the closed workspace and back', () => {
    expect(toggledSplit('split')).toBe('chat')
    expect(toggledSplit('chat')).toBe('split')
  })

  it('brings a closed chat back', () => {
    expect(toggledSplit('ide')).toBe('split')
  })

  it('is labelled for what it does', () => {
    expect(TOGGLE_LABEL).toEqual({ split: 'Hide workspace', chat: 'Show workspace', ide: 'Show chat' })
  })
})

describe('handleRoom', () => {
  it('gives the handle its size while both panes show', () => {
    expect(handleRoom('split', 'x', false, 4)).toBe(4)
    expect(handleRoom('split', 'y', false, 36)).toBe(36)
  })

  it('gives it none once the workspace is snapped shut', () => {
    expect(handleRoom('chat', 'x', false, 4)).toBe(0)
    expect(handleRoom('chat', 'y', false, 36)).toBe(0)
  })

  it('keeps the phone bar while the chat is closed, and no desktop divider', () => {
    expect(handleRoom('ide', 'y', false, 36)).toBe(36)
    expect(handleRoom('ide', 'x', false, 4)).toBe(0)
  })

  it('gives the desktop divider its size while the chat is dragged open', () => {
    expect(handleRoom('ide', 'x', true, 4)).toBe(4)
    expect(handleRoom('ide', 'y', true, 36)).toBe(36)
  })
})

describe('edgeTabShows', () => {
  it('shows on the desktop while the chat rests closed', () => {
    expect(edgeTabShows('ide', 'x', false)).toBe(true)
  })

  it('gives way to the divider during a drag', () => {
    expect(edgeTabShows('ide', 'x', true)).toBe(false)
  })

  it('does not show while the chat is open, or covers the workspace', () => {
    expect(edgeTabShows('split', 'x', false)).toBe(false)
    expect(edgeTabShows('chat', 'x', false)).toBe(false)
  })

  it('does not show on a phone, which has its bar', () => {
    expect(edgeTabShows('ide', 'y', false)).toBe(false)
  })
})

describe('storedSplit', () => {
  it('reads a stored state', () => {
    expect(storedSplit('ide', false, false)).toBe('ide')
    expect(storedSplit('chat', false, false)).toBe('chat')
    expect(storedSplit('split', true, true)).toBe('split')
  })

  it('reads the flags older builds stored', () => {
    expect(storedSplit(null, true, false)).toBe('chat')
    expect(storedSplit(null, false, true)).toBe('ide')
    expect(storedSplit(null, true, true)).toBe('chat')
  })

  it('defaults to the split, also for an unknown value', () => {
    expect(storedSplit(null, false, false)).toBe('split')
    expect(storedSplit('sideways', false, false)).toBe('split')
  })
})
