import { describe, expect, it } from 'vitest'
import {
  ALL_MEMBRANES,
  createGate,
  membraneOptions,
  pickScope,
  scopeKey,
  scopeMembranes,
  scopeValue,
  type MembraneMeta
} from './membrane.js'
import { parseArrangement } from './graphs.js'

const ms: MembraneMeta[] = [
  { id: 'personal', name: 'Personal', workspaceIds: ['_global', 'org-a'] },
  { id: 'team', name: 'Team', workspaceIds: ['org-b'] }
]

describe('pickScope', () => {
  it('is one membrane: the chosen one, else the thread or workspace fallback', () => {
    expect(pickScope(ms, { chosen: 'team' })).toEqual({ kind: 'one', membrane: 'team' })
    expect(pickScope(ms, { chosen: 'gone', threadMembrane: 'personal' })).toEqual({
      kind: 'one',
      membrane: 'personal'
    })
  })

  it('is every membrane, in list order, when All is chosen', () => {
    expect(pickScope(ms, { chosen: ALL_MEMBRANES, threadMembrane: 'team' })).toEqual({
      kind: 'all',
      membranes: ['personal', 'team']
    })
  })

  it('is none until the membranes have loaded, whatever was chosen', () => {
    expect(pickScope([], { chosen: 'team' })).toEqual({ kind: 'none' })
    expect(pickScope([], { chosen: ALL_MEMBRANES })).toEqual({ kind: 'none' })
  })

  it('gives the switcher value, the membranes to load and a key that changes with either', () => {
    const one = pickScope(ms, { chosen: 'team' })
    const all = pickScope(ms, { chosen: ALL_MEMBRANES })
    expect([scopeValue(one), scopeValue(all), scopeValue({ kind: 'none' })]).toEqual(['team', ALL_MEMBRANES, ''])
    expect(scopeMembranes(one)).toEqual(['team'])
    expect(scopeMembranes(all)).toEqual(['personal', 'team'])
    expect(scopeMembranes({ kind: 'none' })).toEqual([])
    expect(scopeKey(all)).not.toBe(
      scopeKey(pickScope([...ms, { id: 'x', name: 'X', workspaceIds: [] }], { chosen: '*' }))
    )
    expect(scopeKey(one)).not.toBe(scopeKey(all))
  })
})

describe('membraneOptions', () => {
  // A select whose value is set before its options exist shows its first option:
  // the switcher read "Personal" over Team's data. Each option carries `selected`.
  it('marks the membrane whose data is shown as selected, and only it', () => {
    const opts = membraneOptions(ms, pickScope(ms, { chosen: 'team' }))
    expect(opts.map((o) => [o.value, o.label, o.selected])).toEqual([
      [ALL_MEMBRANES, 'All membranes', false],
      ['personal', 'Personal', false],
      ['team', 'Team', true]
    ])
  })

  it('selects All in the All scope; one membrane has no All option', () => {
    expect(membraneOptions(ms, pickScope(ms, { chosen: ALL_MEMBRANES })).filter((o) => o.selected)).toEqual([
      { value: ALL_MEMBRANES, label: 'All membranes', selected: true }
    ])
    expect(membraneOptions([ms[0]], pickScope([ms[0]], {})).map((o) => o.value)).toEqual(['personal'])
  })
})

describe('createGate', () => {
  // personal → team → personal: an answer for an earlier pick must not land
  // over a later one, even when both asked for the same membrane.
  it('lets only the newest request apply', () => {
    const gate = createGate()
    const first = gate.next()
    const second = gate.next()
    expect(first()).toBe(false)
    expect(second()).toBe(true)
    const third = gate.next()
    expect(second()).toBe(false)
    expect(third()).toBe(true)
  })
})

describe('parseArrangement', () => {
  // A bad saved value threw inside the membrane effect, so that membrane's graphs never loaded.
  it('reads a saved arrangement, anything unreadable is all', () => {
    expect(parseArrangement(JSON.stringify({ mode: 'solo', id: 'v1' }))).toEqual({ mode: 'solo', id: 'v1' })
    expect(parseArrangement(JSON.stringify({ mode: 'all' }))).toEqual({ mode: 'all' })
    expect(parseArrangement('{not json')).toEqual({ mode: 'all' })
    expect(parseArrangement(JSON.stringify({ mode: 'solo' }))).toEqual({ mode: 'all' })
    expect(parseArrangement('null')).toEqual({ mode: 'all' })
    expect(parseArrangement(null)).toEqual({ mode: 'all' })
  })
})
