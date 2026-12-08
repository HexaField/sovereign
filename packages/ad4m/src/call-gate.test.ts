import { describe, it, expect } from 'vitest'
import { addressesAgent, formatCallLine, gateLine, type CallGateState } from './call-gate.js'

const cfg = { names: ['Hex'], followUpMs: 0 }

describe('addressesAgent', () => {
  it('matches a name as a whole word, in any case', () => {
    for (const t of ['Hex, what is two plus two?', 'hey hex', 'HEX!', 'thanks, Hex.', "Hex's turn", '"hex"']) {
      expect(addressesAgent(t, ['Hex'])).toBe(true)
    }
  })
  it('does not match inside another word', () => {
    for (const t of ['the hexagon', 'Hexa', 'sixhex', 'hex_1', 'hexé', 'we are done']) {
      expect(addressesAgent(t, ['Hex'])).toBe(false)
    }
  })
  it('takes any of several names and ignores blanks and regex characters', () => {
    expect(addressesAgent('okay Hexa, go', ['Hex', 'Hexa'])).toBe(true)
    expect(addressesAgent('anything', ['', '  '])).toBe(false)
    expect(addressesAgent('a.b here', ['a.b'])).toBe(true)
    expect(addressesAgent('axb here', ['a.b'])).toBe(false)
    expect(addressesAgent('Hex', [])).toBe(false)
  })
})

describe('gateLine', () => {
  it('starts a turn on an addressed line and sends any other line as context', () => {
    expect(gateLine('Hex, what is two plus two?', 1000, {}, cfg)).toMatchObject({ addressed: true, startTurn: true })
    expect(gateLine('so anyway the build broke', 1000, {}, cfg)).toMatchObject({ addressed: false, startTurn: false })
  })

  it('without a follow-up window, a line after an addressed one is context', () => {
    const first = gateLine('Hex, hi', 1000, {}, cfg)
    expect(gateLine('and one more thing', 1500, first.state, cfg).startTurn).toBe(false)
  })

  it('with a window, lines inside it start turns, lines after it do not', () => {
    const c = { names: ['Hex'], followUpMs: 5000 }
    let state: CallGateState = {}
    const run = (t: string, at: number) => {
      const v = gateLine(t, at, state, c)
      state = v.state
      return v
    }
    expect(run('chatter', 0).startTurn).toBe(false)
    expect(run('Hex, status?', 10_000).startTurn).toBe(true)
    expect(run('and the tests?', 13_000)).toMatchObject({ addressed: false, startTurn: true })
    expect(run('ok thanks', 15_000).startTurn).toBe(true) // 5000 after the addressed line: the edge counts
    expect(run('more', 15_001).startTurn).toBe(false) // a follow-up did not renew the window
  })

  it('an addressed line renews the window', () => {
    const c = { names: ['Hex'], followUpMs: 5000 }
    const a = gateLine('Hex, one', 0, {}, c)
    const b = gateLine('Hex, two', 4000, a.state, c)
    expect(gateLine('and', 8000, b.state, c).startTurn).toBe(true)
  })

  it('the window never opens for a line before any addressed one', () => {
    expect(gateLine('hi', 0, {}, { names: ['Hex'], followUpMs: 5000 }).startTurn).toBe(false)
  })
})

describe('formatCallLine', () => {
  it('writes "Name: words" on one line', () => {
    expect(formatCallLine('Alex', 'Hex,\n what  time is it?')).toBe('Alex: Hex, what time is it?')
    expect(formatCallLine('', 'hi')).toBe('Someone: hi')
  })
})
