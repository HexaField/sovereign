import { describe, expect, it } from 'vitest'
import {
  ALL_MEMBRANES,
  coalesce,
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

describe('coalesce', () => {
  /** A load whose runs finish only when the test says so. */
  const loads = () => {
    const runs: Array<() => void> = []
    const fn = () => new Promise<void>((r) => runs.push(r))
    return { runs, load: coalesce(fn) }
  }
  const tick = () => new Promise((r) => setTimeout(r, 0))

  it('finishes under a stream of calls: one run at a time, and one more for all the calls made during it', async () => {
    const { runs, load } = loads()
    const first = load()
    const during = [load(), load(), load()]
    expect(runs).toHaveLength(1)
    runs[0]()
    await first
    await tick()
    expect(runs).toHaveLength(2)
    runs[1]()
    await Promise.all(during)
    expect(runs).toHaveLength(2)
  })

  it('resolves a call only after a run that started after it', async () => {
    const { runs, load } = loads()
    void load()
    let done = false
    void load().then(() => (done = true))
    runs[0]()
    await tick()
    expect(done).toBe(false)
    runs[1]()
    await tick()
    expect(done).toBe(true)
  })

  it('runs the queued load after a run that failed', async () => {
    let calls = 0
    const load = coalesce(async () => {
      calls++
      if (calls === 1) throw new Error('down')
    })
    const first = load()
    const after = load()
    await expect(first).rejects.toThrow('down')
    await after
    expect(calls).toBe(2)
  })

  it('starts at once when nothing runs', async () => {
    const { runs, load } = loads()
    const a = load()
    runs[0]()
    await a
    void load()
    expect(runs).toHaveLength(2)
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
