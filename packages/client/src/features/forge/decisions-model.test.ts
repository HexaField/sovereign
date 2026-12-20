import type { Decision } from '@sovereign/core'
import { STALE_RESOLUTION } from '@sovereign/core/forge'
import { describe, expect, it } from 'vitest'
import {
  ageLabel,
  DEFAULT_DECISION_FILTERS,
  decisionFilterOptions,
  deliverySummary,
  filterDecisions,
  groupDecisionsBy,
  knownGroups,
  NONE,
  openCount,
  parseDecisionFilters,
  resolveBodies,
  resolveAcross,
  byMembrane,
  loadDecisionsAcross,
  sectionDecisions,
  DECISION_GROUP_BYS,
  draftResolution,
  isStaleResolution,
  toggleStale,
  writeNote,
  pickOption,
  answeredDecisions,
  sortDecisions,
  sourceTarget,
  threadLabel,
  toggleSection,
  type DecisionFilters
} from './decisions-model.js'

const d = (n: number, over: Partial<Decision> = {}): Decision => ({
  id: `forge-decision://demo/${n}`,
  membrane: 'demo',
  question: `Question ${n}?`,
  status: 'open',
  createdAt: `2026-10-${String(10 + n).padStart(2, '0')}T00:00:00.000Z`,
  ...over
})

const NAMES: Record<string, string> = { 'thread-a': 'Indexer', 'thread-b': 'Release' }
const name = (id: string) => NAMES[id]

const LIST: Decision[] = [
  d(1, {
    group: 'Index',
    threadId: 'thread-a',
    source: { kind: 'plan', ref: 'plan:engine/plans/index.md', label: 'Index plan' }
  }),
  d(2, { group: 'release', threadId: 'thread-b', options: ['Friday', 'Monday'] }),
  d(3, { threadId: 'thread-a', source: { kind: 'thread', ref: 'thread-a' }, context: 'Mentions **SQLite**' }),
  d(4, { status: 'resolved', resolution: 'Yes', group: 'Index' }),
  d(5, { source: { kind: 'other', ref: 'standup' } })
]
const f = (over: Partial<DecisionFilters> = {}): DecisionFilters => ({ ...DEFAULT_DECISION_FILTERS, ...over })
const ids = (list: Decision[]) => list.map((x) => Number(x.id.split('/').pop()))

describe('decisions model', () => {
  it('parses saved filters, falling back to open / newest / no sub-grouping', () => {
    expect(parseDecisionFilters(null)).toEqual(DEFAULT_DECISION_FILTERS)
    expect(parseDecisionFilters('not json')).toEqual(DEFAULT_DECISION_FILTERS)
    expect(DEFAULT_DECISION_FILTERS.groupBy).toBe('none')
    expect(parseDecisionFilters('{}').groupBy).toBe('none')
    expect(parseDecisionFilters(JSON.stringify({ groupBy: 'group' })).groupBy).toBe('group')
    // Threads are always sections now: a saved "by thread" reads as no sub-grouping.
    expect(parseDecisionFilters(JSON.stringify({ groupBy: 'thread' })).groupBy).toBe('none')
    expect(DECISION_GROUP_BYS.map((g) => g.value)).toEqual(['none', 'group'])
    expect(
      parseDecisionFilters(
        JSON.stringify({
          status: 'all',
          groups: ['Index', 3],
          sourceKinds: ['plan', 'chat'],
          sort: 'thread',
          groupBy: 'x',
          q: 'db'
        })
      )
    ).toEqual({
      ...DEFAULT_DECISION_FILTERS,
      status: 'all',
      groups: ['Index'],
      sourceKinds: ['plan'],
      sort: 'thread',
      q: 'db'
    })
  })

  it('filters by status, group, thread, source kind and text', () => {
    expect(ids(filterDecisions(LIST, f()))).toEqual([1, 2, 3, 5])
    expect(ids(filterDecisions(LIST, f({ status: 'resolved' })))).toEqual([4])
    expect(ids(filterDecisions(LIST, f({ status: 'all', groups: ['Index'] })))).toEqual([1, 4])
    expect(ids(filterDecisions(LIST, f({ groups: [NONE] })))).toEqual([3, 5])
    expect(ids(filterDecisions(LIST, f({ threads: ['thread-a', NONE] })))).toEqual([1, 3, 5])
    expect(ids(filterDecisions(LIST, f({ sourceKinds: ['plan', 'none'] })))).toEqual([1, 2])
    expect(ids(filterDecisions(LIST, f({ q: 'sqlite' })))).toEqual([3])
    expect(ids(filterDecisions(LIST, f({ q: 'monday' })))).toEqual([2])
    expect(ids(filterDecisions(LIST, f({ q: 'release' }), name))).toEqual([2])
    expect(ids(filterDecisions(LIST, f({ q: 'indexer' }), name))).toEqual([1, 3])
  })

  it('sorts newest, oldest, by group, thread name and source; unnamed last, newest first within a key', () => {
    expect(ids(sortDecisions(LIST, 'newest'))).toEqual([5, 4, 3, 2, 1])
    expect(ids(sortDecisions(LIST, 'oldest'))).toEqual([1, 2, 3, 4, 5])
    expect(ids(sortDecisions(LIST, 'group'))).toEqual([4, 1, 2, 5, 3])
    expect(ids(sortDecisions(LIST, 'thread', name))).toEqual([3, 1, 2, 5, 4])
    expect(ids(sortDecisions(LIST, 'source'))).toEqual([5, 1, 3, 4, 2])
  })

  it('groups by group or thread into labelled sections, named first', () => {
    const open = filterDecisions(LIST, f())
    expect(groupDecisionsBy(open, 'none')).toEqual([{ key: 'all', label: 'All', items: open }])
    expect(groupDecisionsBy([], 'none')).toEqual([])
    expect(groupDecisionsBy(open, 'group').map((s) => [s.key, s.label, ids(s.items)])).toEqual([
      ['Index', 'Index', [1]],
      ['release', 'release', [2]],
      [NONE, 'No group', [3, 5]]
    ])
    expect(groupDecisionsBy(open, 'thread', name).map((s) => [s.key, s.label, ids(s.items)])).toEqual([
      ['thread-a', 'Indexer', [1, 3]],
      ['thread-b', 'Release', [2]],
      [NONE, 'No thread', [5]]
    ])
  })

  it('offers filter choices with counts for the status shown, and the known groups', () => {
    const o = decisionFilterOptions(LIST, 'open', name)
    expect(o.groups).toEqual([
      { value: 'Index', label: 'Index', count: 1 },
      { value: 'release', label: 'release', count: 1 },
      { value: NONE, label: 'No group', count: 2 }
    ])
    expect(o.threads.map((t) => [t.label, t.count])).toEqual([
      ['Indexer', 2],
      ['Release', 1],
      ['No thread', 1]
    ])
    expect(o.sourceKinds.map((s) => [s.value, s.count])).toEqual([
      ['other', 1],
      ['plan', 1],
      ['thread', 1],
      ['none', 1]
    ])
    expect(knownGroups(LIST)).toEqual(['Index', 'release'])
    expect(openCount(LIST)).toBe(4)
  })

  it('keeps a picked choice with no decisions left in its menu, at 0, so it can be unticked', () => {
    // Every open decision of thread-gone was resolved while its filter was on.
    const o = decisionFilterOptions(LIST, 'open', name, {
      groups: ['Done'],
      threads: ['thread-gone'],
      sourceKinds: ['node']
    })
    expect(o.threads.find((t) => t.value === 'thread-gone')).toEqual({
      value: 'thread-gone',
      label: threadLabel('thread-gone', name),
      count: 0
    })
    expect(o.groups.find((g) => g.value === 'Done')).toEqual({ value: 'Done', label: 'Done', count: 0 })
    expect(o.sourceKinds.find((s) => s.value === 'node')?.count).toBe(0)
    // A picked choice that still has decisions keeps its real count.
    expect(decisionFilterOptions(LIST, 'open', name, { threads: ['thread-a'] }).threads[0]).toMatchObject({
      value: 'thread-a',
      count: 2
    })
  })

  it('selects a whole section, and clears it when all are selected', () => {
    const one = toggleSection(new Set(['x']), ['a', 'b'])
    expect([...one].sort()).toEqual(['a', 'b', 'x'])
    expect([...toggleSection(one, ['a', 'b'])]).toEqual(['x'])
    expect([...toggleSection(new Set(['a']), ['a', 'b'])].sort()).toEqual(['a', 'b'])
  })

  it('builds one resolve body per membrane, in order, each with its own membrane, skipping resolved and blank ones', () => {
    const t = (n: number, over: Partial<Decision> = {}) =>
      d(n, { id: `forge-decision://team/${n}`, membrane: 'team', ...over })
    const picked = [LIST[2], t(7), LIST[0], LIST[3], LIST[1], t(8), t(9, { status: 'resolved' })]
    const bodies = resolveBodies(picked, {
      [LIST[2].id]: { note: '  SQLite  ' },
      [LIST[0].id]: { choice: 'Postgres', note: '' },
      [LIST[1].id]: { note: '   ' },
      'forge-decision://team/7': { note: 'ship' },
      'forge-decision://team/8': { choice: 'b', note: 'later' },
      'forge-decision://team/9': { note: 'too late' }
    })
    expect(bodies).toEqual([
      {
        membrane: 'demo',
        items: [
          { id: LIST[2].id, resolution: 'SQLite' },
          { id: LIST[0].id, resolution: 'Postgres' }
        ]
      },
      {
        membrane: 'team',
        items: [
          { id: 'forge-decision://team/7', resolution: 'ship' },
          { id: 'forge-decision://team/8', resolution: 'b\nlater' }
        ]
      }
    ])
    expect(resolveBodies([LIST[3]], { [LIST[3].id]: { note: 'x' } })).toEqual([])
  })

  it('splits decisions by their own membrane for the bulk writes', () => {
    const team = d(7, { id: 'forge-decision://team/7', membrane: 'team' })
    expect(byMembrane([LIST[0], team, LIST[1]])).toEqual([
      { membrane: 'demo', ids: [LIST[0].id, LIST[1].id] },
      { membrane: 'team', ids: [team.id] }
    ])
  })

  it('resolves across membranes: one call each, results merged, a failed membrane named', async () => {
    const team = d(7, { id: 'forge-decision://team/7', membrane: 'team', threadId: 'thread-b' })
    const gone = d(8, { id: 'forge-decision://gone/8', membrane: 'gone' })
    const drafts = { [LIST[0].id]: { note: 'a' }, [team.id]: { note: 'b' }, [gone.id]: { note: 'c' } }
    const calls: string[] = []
    const res = await resolveAcross(
      [LIST[0], team, gone],
      drafts,
      async (body) => {
        calls.push(body.membrane)
        if (body.membrane === 'gone') throw new Error('no such membrane')
        const resolved = [LIST[0], team].filter((x) => x.membrane === body.membrane)
        return {
          resolved,
          deliveries: resolved.map((x) => ({ threadId: x.threadId!, ids: [x.id], sent: true }))
        }
      },
      (m) => ({ demo: 'Demo', team: 'Team' })[m]
    )
    expect(calls).toEqual(['demo', 'team', 'gone'])
    expect(res.resolved.map((x) => x.id)).toEqual([LIST[0].id, team.id])
    expect(deliverySummary(res, name)).toBe(
      'Resolved 2 decisions. Sent 2 messages: Indexer (1 decision), Release (1 decision). Could not resolve in gone: no such membrane.'
    )
  })

  it('sends every membrane at once: a slow delivery in one does not hold the next back', async () => {
    const team = d(7, { id: 'forge-decision://team/7', membrane: 'team', threadId: 'thread-b' })
    const drafts = { [LIST[0].id]: { note: 'a' }, [team.id]: { note: 'b' } }
    const started: string[] = []
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const pending = resolveAcross([LIST[0], team], drafts, async (body) => {
      started.push(body.membrane)
      if (body.membrane === 'demo') await held
      return { resolved: [body.membrane === 'demo' ? LIST[0] : team], deliveries: [] }
    })
    await Promise.resolve()
    expect(started).toEqual(['demo', 'team'])
    release()
    expect((await pending).resolved.map((x) => x.id)).toEqual([LIST[0].id, team.id])
  })

  it('loads every membrane of the scope and merges them; a failing membrane keeps the rest', async () => {
    const team = d(7, { id: 'forge-decision://team/7', membrane: 'team' })
    const res = await loadDecisionsAcross(
      ['demo', 'team', 'gone'],
      async (m) => {
        if (m === 'gone') throw new Error('502')
        return m === 'demo' ? [LIST[0]] : [{ ...team, membrane: undefined as unknown as string }]
      },
      (m) => (m === 'gone' ? 'Gone' : m)
    )
    expect(res.decisions.map((x) => [x.id, x.membrane])).toEqual([
      [LIST[0].id, 'demo'],
      [team.id, 'team']
    ])
    expect(res.error).toBe('Gone: 502')
    const one = await loadDecisionsAcross(['demo'], async () => {
      throw new Error('offline')
    })
    expect(one).toEqual({ decisions: [], error: 'offline' })
  })

  it('sections by membrane, then by thread (No thread last), groups nested on request', () => {
    const team = (n: number, over: Partial<Decision> = {}) =>
      d(n, { id: `forge-decision://team/${n}`, membrane: 'team', ...over })
    const list = [...filterDecisions(LIST, f()), team(6, { threadId: 'thread-b' }), team(7)]
    const membranes = [
      { id: 'team', name: 'Team', color: '#0af' },
      { id: 'demo', name: 'Demo' }
    ]
    const out = sectionDecisions(list, { groupBy: 'none', membranes, name })
    expect(
      out.map((m) => [m.key, m.label, m.count, m.threads.map((t) => [t.key, t.label, ids(t.items), t.groups])])
    ).toEqual([
      [
        'team',
        'Team',
        2,
        [
          ['thread-b', 'Release', [6], null],
          [NONE, 'No thread', [7], null]
        ]
      ],
      [
        'demo',
        'Demo',
        4,
        [
          ['thread-a', 'Indexer', [1, 3], null],
          ['thread-b', 'Release', [2], null],
          [NONE, 'No thread', [5], null]
        ]
      ]
    ])
    expect(out[0].color).toBe('#0af')
    const grouped = sectionDecisions(filterDecisions(LIST, f()), { groupBy: 'group', membranes, name })
    expect(grouped[0].threads[0].groups!.map((g) => [g.label, ids(g.items)])).toEqual([
      ['Index', [1]],
      ['No group', [3]]
    ])
    // A membrane missing from the list still gets a section, named by its id.
    expect(sectionDecisions([team(6)], { groupBy: 'none', membranes: [], name }).map((m) => m.label)).toEqual(['team'])
    expect(sectionDecisions([], { groupBy: 'none', membranes, name })).toEqual([])
  })

  it('answers with the picked option, the written note, or the option followed by the note', () => {
    expect(draftResolution(undefined)).toBe('')
    expect(draftResolution({ note: ' only words ' })).toBe('only words')
    expect(draftResolution({ choice: 'Postgres', note: '' })).toBe('Postgres')
    expect(draftResolution({ choice: 'Postgres', note: ' but keep SQLite for tests ' })).toBe(
      'Postgres\nbut keep SQLite for tests'
    )
  })

  it('marks a decision stale: the stale answer replaces the option and note, writing takes the mark off', () => {
    const stale = toggleStale({ choice: 'Yes', note: 'maybe' })
    expect(stale.stale).toBe(true)
    expect(draftResolution(stale)).toBe(STALE_RESOLUTION)
    expect(draftResolution(toggleStale(undefined))).toBe(STALE_RESOLUTION)
    // A second press unmarks, the option and note come back.
    expect(draftResolution(toggleStale(stale))).toBe('Yes\nmaybe')
    // Typing an answer replaces the stale mark.
    expect(draftResolution(writeNote(stale, 'still needed'))).toBe('Yes\nstill needed')
    expect(isStaleResolution(STALE_RESOLUTION)).toBe(true)
    expect(isStaleResolution('Yes')).toBe(false)
    // A stale draft counts as answered and goes out with the batch.
    const bodies = resolveBodies([d(1)], { [d(1).id]: stale })
    expect(bodies[0]!.items).toEqual([{ id: d(1).id, resolution: STALE_RESOLUTION }])
    expect(
      filterDecisions([d(1, { status: 'resolved', resolution: STALE_RESOLUTION })], {
        ...DEFAULT_DECISION_FILTERS,
        status: 'all',
        q: 'stale'
      })
    ).toHaveLength(1)
  })

  it('lists the open decisions that have an answer, in list order, whatever is selected or shown', () => {
    // LIST[3] is already resolved; LIST[0]'s answer is blank.
    const answered = answeredDecisions(LIST, {
      [LIST[2].id]: { choice: 'yes', note: '' },
      [LIST[3].id]: { note: 'late' },
      [LIST[0].id]: { note: '  ' },
      [LIST[1].id]: { note: 'because' }
    })
    expect(answered.map((d) => d.id)).toEqual([LIST[1].id, LIST[2].id])
  })

  it('picks an option, keeps the note, and unpicks on a second click', () => {
    const d = pickOption({ note: 'why' }, 'a')
    expect(d).toEqual({ choice: 'a', note: 'why' })
    expect(pickOption(d, 'b')).toEqual({ choice: 'b', note: 'why' })
    expect(pickOption(d, 'a')).toEqual({ note: 'why' })
  })

  it('sums up what went to which thread', () => {
    const resolved = [
      d(1, { threadId: 'thread-a' }),
      d(3, { threadId: 'thread-a' }),
      d(2, { threadId: 'thread-x' }),
      d(5)
    ]
    expect(
      deliverySummary(
        {
          resolved,
          deliveries: [
            { threadId: 'thread-a', ids: ['1', '3'], sent: true },
            { threadId: 'thread-x', ids: ['2'], sent: false, error: 'thread is gone' }
          ]
        },
        name
      )
    ).toBe(
      'Resolved 4 decisions. Sent 1 message: Indexer (2 decisions). Could not reach thread-x: thread is gone. 1 decision had no thread.'
    )
    expect(deliverySummary({ resolved: [d(5)], deliveries: [] })).toBe(
      'Resolved 1 decision. No messages sent. 1 decision had no thread.'
    )
  })

  it('labels ages and resolves source links', () => {
    const now = Date.parse('2026-10-30T12:00:00Z')
    expect(ageLabel('2026-10-30T11:59:40Z', now)).toBe('just now')
    expect(ageLabel('2026-10-30T11:15:00Z', now)).toBe('45m')
    expect(ageLabel('2026-10-30T02:00:00Z', now)).toBe('10h')
    expect(ageLabel('2026-10-27T12:00:00Z', now)).toBe('3d')
    expect(ageLabel('2026-09-01T12:00:00Z', now)).toBe('8w')
    expect(sourceTarget(undefined)).toEqual({ kind: 'none' })
    expect(sourceTarget({ kind: 'thread', ref: 'thread-a' })).toEqual({ kind: 'thread', id: 'thread-a' })
    expect(sourceTarget({ kind: 'node', ref: 'github:github.com/o/r#1' })).toEqual({
      kind: 'node',
      id: 'github:github.com/o/r#1'
    })
    expect(sourceTarget({ kind: 'plan', ref: 'plan:engine/plans/a.md' })).toEqual({
      kind: 'node',
      id: 'plan:engine/plans/a.md'
    })
    expect(sourceTarget({ kind: 'plan', ref: 'engine/plans/a.md' })).toEqual({
      kind: 'node',
      id: 'plan:engine/plans/a.md'
    })
    expect(sourceTarget({ kind: 'plan', ref: '/srv/plans/a.md' })).toEqual({ kind: 'file', path: '/srv/plans/a.md' })
    expect(sourceTarget({ kind: 'other', ref: 'standup' })).toEqual({ kind: 'none' })
  })
})
