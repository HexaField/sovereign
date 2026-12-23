import type { Action } from '@sovereign/core'
import { describe, expect, it } from 'vitest'
import {
  actionsOfThread,
  actionThreadOptions,
  addActionBody,
  canDictateAction,
  canSaveAction,
  dictatedActionBody,
  EMPTY_ACTION_DRAFT,
  filterActions,
  loadActionsAcross,
  openActionCount,
  openActionCountForThread,
  saveHint,
  sectionActions,
  sentLabel,
  sortActions,
  DEFAULT_ACTION_FILTERS
} from './actions-model.js'
import { NONE } from './decisions-model.js'

const a = (n: number, over: Partial<Action> = {}): Action => ({
  id: `forge-action://demo/${n}`,
  membrane: 'demo',
  what: `Do thing ${n}`,
  why: `Because ${n}`,
  how: `Step ${n}`,
  status: 'open',
  createdAt: `2026-10-${String(10 + n).padStart(2, '0')}T00:00:00.000Z`,
  ...over
})

const NAMES: Record<string, string> = { 'thread-a': 'Indexer', 'thread-b': 'Release' }
const name = (id: string) => NAMES[id]
const LIST: Action[] = [
  a(1, { threadId: 'thread-a' }),
  a(2, { threadId: 'thread-b', how: 'Run the **deploy** script' }),
  a(3),
  a(4, { status: 'done', threadId: 'thread-a', doneAt: '2026-10-20T00:00:00.000Z' }),
  a(5, { status: 'dropped', doneAt: '2026-10-25T00:00:00.000Z', membrane: 'other' })
]
const ids = (l: Action[]) => l.map((x) => Number(x.id.split('/').pop()))

describe('actions model', () => {
  it('filters by status: done covers dropped too', () => {
    expect(ids(filterActions(LIST, DEFAULT_ACTION_FILTERS))).toEqual([1, 2, 3])
    expect(ids(filterActions(LIST, { ...DEFAULT_ACTION_FILTERS, status: 'done' }))).toEqual([4, 5])
    expect(ids(filterActions(LIST, { ...DEFAULT_ACTION_FILTERS, status: 'all' }))).toEqual([1, 2, 3, 4, 5])
  })

  it('filters by thread (NONE = no thread) and by search over what, why, how and thread name', () => {
    const all = { ...DEFAULT_ACTION_FILTERS, status: 'all' as const }
    expect(ids(filterActions(LIST, { ...all, threads: ['thread-a'] }))).toEqual([1, 4])
    expect(ids(filterActions(LIST, { ...all, threads: [NONE] }))).toEqual([3, 5])
    expect(ids(filterActions(LIST, { ...all, threads: ['thread-a', NONE] }))).toEqual([1, 3, 4, 5])
    expect(ids(filterActions(LIST, { ...all, q: 'DEPLOY' }))).toEqual([2])
    expect(ids(filterActions(LIST, { ...all, q: 'because 3' }))).toEqual([3])
    expect(ids(filterActions(LIST, { ...all, q: 'release' }, name))).toEqual([2])
  })

  it('sorts open first newest first, then closed by when they closed', () => {
    expect(ids(sortActions(LIST))).toEqual([3, 2, 1, 5, 4])
  })

  it('counts open actions, overall and for a thread', () => {
    expect(openActionCount(LIST)).toBe(3)
    expect(actionsOfThread(LIST, 'thread-a').map((x) => x.id)).toEqual([LIST[3].id, LIST[0].id])
    expect(openActionCountForThread(LIST, 'thread-a')).toBe(1)
    expect(openActionCountForThread(LIST, 'nope')).toBe(0)
    expect(openActionCountForThread(LIST, null)).toBe(0)
  })

  it('sections by membrane then thread, No thread last', () => {
    const s = sectionActions(LIST, {
      name,
      membranes: [
        { id: 'other', name: 'Other', color: '#fa0' },
        { id: 'demo', name: 'Demo' }
      ],
      showMembranes: true
    })
    expect(s.map((m) => m.label)).toEqual(['Other', 'Demo'])
    expect(s[0].color).toBe('#fa0')
    expect(s[1].threads.map((t) => t.label)).toEqual(['Release', 'Indexer', 'No thread'])
    expect(s[1].threads[1].items.map((x) => x.id)).toEqual([LIST[0].id, LIST[3].id])
    expect(sectionActions([], {})).toEqual([])
    // One membrane level when the list is not across membranes.
    expect(sectionActions(LIST, { showMembranes: false })).toHaveLength(1)
  })

  it('offers thread filter options with counts, keeping a picked one with none', () => {
    const o = actionThreadOptions(LIST, ['gone'], name)
    expect(o.find((x) => x.value === 'thread-a')).toMatchObject({ label: 'Indexer', count: 2 })
    expect(o.find((x) => x.value === NONE)).toMatchObject({ label: 'No thread', count: 2 })
    expect(o.find((x) => x.value === 'gone')).toMatchObject({ count: 0 })
  })

  it('loads across membranes, keeping the ones that load when another fails', async () => {
    const res = await loadActionsAcross(
      ['demo', 'broken'],
      async (m) => {
        if (m === 'broken') throw new Error('HTTP 500')
        return [{ ...a(1), membrane: '' }]
      },
      (id) => (id === 'broken' ? 'Broken' : undefined)
    )
    expect(res.actions).toHaveLength(1)
    expect(res.actions[0].membrane).toBe('demo')
    expect(res.error).toBe('Broken: HTTP 500')
  })
})

describe('the add form', () => {
  const d = (over = {}) => ({ ...EMPTY_ACTION_DRAFT, ...over })

  it('needs what, and without a thread also why and how', () => {
    expect(canSaveAction(d())).toBe(false)
    expect(canSaveAction(d({ what: 'x' }))).toBe(false)
    expect(canSaveAction(d({ what: 'x', why: 'y' }))).toBe(false)
    expect(canSaveAction(d({ what: 'x', why: 'y', how: '  ' }))).toBe(false)
    expect(canSaveAction(d({ what: 'x', why: 'y', how: 'z' }))).toBe(true)
    expect(canSaveAction(d({ what: '  ', why: 'y', how: 'z' }))).toBe(false)
    // A thread fills in the rest.
    expect(canSaveAction(d({ what: 'x', threadId: 'thread-a' }))).toBe(true)
    expect(canSaveAction(d({ threadId: 'thread-a' }))).toBe(false)
  })

  it('says why Save is off', () => {
    expect(saveHint(d())).toBe('Say what to do.')
    expect(saveHint(d({ what: 'x' }))).toMatch(/why and how/)
    expect(saveHint(d({ what: 'x', why: 'y', how: 'z' }))).toBeNull()
  })

  it('builds the request: trimmed, and a thread with an empty field asks it to fill in', () => {
    expect(addActionBody(d({ what: ' x ', why: ' y ', how: ' z ' }))).toEqual({ what: 'x', why: 'y', how: 'z' })
    expect(addActionBody(d({ what: 'x', threadId: 'thread-a' }))).toEqual({
      what: 'x',
      threadId: 'thread-a',
      fill: true
    })
    expect(addActionBody(d({ what: 'x', why: 'y', how: 'z', threadId: 'thread-a' }))).toEqual({
      what: 'x',
      why: 'y',
      how: 'z',
      threadId: 'thread-a'
    })
  })

  it('turns a dictated sentence into a what for a thread to fill in', () => {
    expect(dictatedActionBody('  rotate   the\nkey ', 'thread-a')).toEqual({
      what: 'rotate the key',
      threadId: 'thread-a',
      fill: true
    })
    expect(dictatedActionBody('   ', 'thread-a')).toBeNull()
    // No thread: nothing could fill in why and how.
    expect(dictatedActionBody('rotate the key', null)).toBeNull()
    expect(canDictateAction(null)).toBe(false)
    expect(canDictateAction('thread-a')).toBe(true)
  })

  it('words the sent note', () => {
    expect(sentLabel('thread-a', name)).toBe('Sent to Indexer')
    expect(sentLabel('thread-z', name)).toBe('Sent to thread-z')
  })
})
