import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ASSESSMENT_DEFAULT_LIMIT,
  type GoalActor,
  type GoalSource,
  type GoalStore,
  type WorkNode,
  type WorkStream
} from '@sovereign/core'
import { createForgeGoalStore, createForgeMetaStore } from '@sovereign/tasks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createGoalService, GoalError, rootGoalId, type GoalService } from './goal-service.js'
import { computeGoalState, goalMarkers } from './goal-state.js'

const alex: GoalActor = { source: 'person', person: 'Alex' }
const planSource: GoalSource = { kind: 'plan', ref: 'plan:acme/widget.md' }
const NOT_PERSON: GoalActor[] = [
  { source: 'agent', by: 'thread-1' },
  { source: 'rethink', by: 'rethink' },
  { source: 'script', by: 'refresh' },
  { source: 'person', person: ' ' },
  undefined as never
]

let tmp: string
let writes: string[]
let store: GoalStore
let svc: GoalService

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-goal-'))
  const inner = createForgeGoalStore(createForgeMetaStore({ dir: tmp, connect: null }))
  writes = []
  store = {
    ...inner,
    putGoal: (g) => (writes.push('putGoal'), inner.putGoal(g)),
    deleteGoal: (id) => (writes.push('deleteGoal'), inner.deleteGoal(id)),
    putAssessment: (a) => (writes.push('putAssessment'), inner.putAssessment(a))
  }
  svc = createGoalService({ store, now: () => Date.parse('2026-10-20T00:00:00Z') })
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

const status = async (p: Promise<unknown>) => ((await p.catch((e) => e)) as GoalError).status
const root = rootGoalId('goal')
const open1 = () => ({ graph: graphOf([pr(1, 'open')]), decisions: [] })
const ok = {
  stateLine: 'Going well',
  stateText: 'Three of four merged.',
  openQuestions: [],
  blockers: [],
  confidence: 0.7
}

describe('root goals: a card for every root work stream, with no stored item', () => {
  it('list derives one view per root stream and writes nothing', async () => {
    const graph = graphOf([pr(1, 'merged'), pr(2, 'open', ['sub'])], [], ['goal', 'sub', 'other'])
    const views = await svc.list('acme', { graph, decisions: [] })
    // `sub` has a parent, so it has no card until a person pins it.
    expect(views.map((v) => v.id).sort()).toEqual([rootGoalId('goal'), rootGoalId('other')])
    const goal = views.find((v) => v.id === root)!
    expect(goal).toMatchObject({
      membrane: 'acme',
      title: 'goal',
      anchor: { kind: 'stream', ref: 'goal' },
      intentionSource: { kind: 'stream', ref: 'goal' },
      targetConcepts: [],
      stored: false,
      status: 'on_track',
      progressDone: 1,
      progressTotal: 2
    })
    expect(goal.createdBy).toBeUndefined()
    expect(writes).toEqual([])
  })

  it('an id is deterministic and encodes the task id', () => {
    expect(rootGoalId('task://abc 1')).toBe('goal://stream/task%3A%2F%2Fabc%201')
  })

  it('get reads a derived goal by id, and only in its own membrane', async () => {
    expect((await svc.get(root, 'acme', open1()))?.anchor.ref).toBe('goal')
    expect(await svc.get(root, 'other', open1())).toBeUndefined()
    expect(await svc.get(rootGoalId('missing'), 'acme', open1())).toBeUndefined()
    expect(await svc.get('goal://nope', 'acme', open1())).toBeUndefined()
  })

  it('setTargetConcepts on a root goal creates the stored item, and list joins it without a repeat card', async () => {
    const item = await svc.setTargetConcepts(root, 'acme', ['a.md', 'a.md', 'b.md'], alex)
    expect(item).toMatchObject({ id: root, targetConcepts: ['a.md', 'b.md'], createdBy: 'Alex' })
    const views = await svc.list('acme', open1())
    expect(views).toHaveLength(1)
    expect(views[0]).toMatchObject({ id: root, stored: true, targetConcepts: ['a.md', 'b.md'], createdBy: 'Alex' })
    await svc.setTargetConcepts(root, 'acme', ['c.md'], alex)
    expect((await svc.get(root, 'acme', open1()))?.targetConcepts).toEqual(['c.md'])
    expect(await svc.list('acme', open1())).toHaveLength(1)
  })

  it('unpin removes the stored item; the root card stays, derived again', async () => {
    await svc.setTargetConcepts(root, 'acme', ['a.md'], alex)
    await svc.unpin(root, alex)
    const view = (await svc.list('acme', open1()))[0]!
    expect(view).toMatchObject({ id: root, stored: false, targetConcepts: [] })
  })
})

describe('pin and unpin', () => {
  it('a person pins a stream or a thread; the view holds the state computed from the facts', async () => {
    const graph = graphOf([pr(1, 'merged'), pr(2, 'open', ['sub'])], [], ['goal', 'sub'])
    const sub = await svc.pin(
      'acme',
      { anchor: { kind: 'stream', ref: 'sub' }, intentionSource: planSource, parent: root, targetConcepts: ['x.md'] },
      alex
    )
    const thread = await svc.pin(
      'acme',
      { anchor: { kind: 'thread', ref: 'thread-9' }, intentionSource: { kind: 'thread', ref: 'thread-9' } },
      alex
    )
    expect(sub.id).toMatch(/^goal:\/\/[0-9a-f-]{36}$/)
    expect(sub).toMatchObject({ membrane: 'acme', parent: root, targetConcepts: ['x.md'], createdBy: 'Alex' })
    const views = await svc.list('acme', { graph, decisions: [] })
    const byId = new Map(views.map((v) => [v.id, v]))
    expect(byId.get(sub.id)).toMatchObject({
      stored: true,
      title: 'sub',
      status: 'on_track',
      progressDone: 0,
      progressTotal: 1
    })
    expect(byId.get(thread.id)).toMatchObject({
      stored: true,
      title: 'thread-9',
      status: 'not_started',
      progressTotal: 0,
      remaining: [],
      blockers: []
    })
    expect(byId.get(root)?.status).not.toBe('done')
  })

  it('the parent is done only when every child goal is done; a blocked child blocks it', async () => {
    const kid = await svc.pin(
      'acme',
      { anchor: { kind: 'stream', ref: 'kid' }, intentionSource: planSource, parent: root },
      alex
    )
    const facts = (kidPr: WorkNode, extra: WorkNode[] = [], edges: ReturnType<typeof edge>[] = []) => ({
      graph: graphOf([pr(1, 'merged'), kidPr, ...extra], edges, ['goal', 'kid']),
      decisions: []
    })
    const rootOf = async (f: ReturnType<typeof facts>) => (await svc.get(root, 'acme', f))!
    expect((await rootOf(facts(pr(2, 'open', ['kid'])))).status).toBe('on_track')
    expect((await rootOf(facts(pr(2, 'merged', ['kid'])))).status).toBe('done')
    const blocked = await rootOf(facts(pr(3, 'open', ['kid']), [pr(20, 'open', [])], [edge(3, 20)]))
    expect(blocked.status).toBe('blocked')
    expect(blocked.blockers.map((b) => b.text)).toContain('1 sub-goal blocked')
    // The pinned stream has one card, not a stored one and a derived one.
    const views = await svc.list('acme', facts(pr(2, 'open', ['kid'])))
    expect(views.filter((v) => v.anchor.ref === 'kid').map((v) => v.id)).toEqual([kid.id])
  })

  it('refuses a repeat anchor (409), a parent that is not a goal of the membrane (400), and a bad source or anchor', async () => {
    const input = { anchor: { kind: 'stream' as const, ref: 'sub' }, intentionSource: planSource }
    await svc.pin('acme', input, alex)
    expect(await status(svc.pin('acme', input, alex))).toBe(409)
    // A root goal that a person set something on has a stored item, so its anchor is taken as well.
    await svc.setTargetConcepts(root, 'acme', [], alex)
    expect(await status(svc.pin('acme', { ...input, anchor: { kind: 'stream', ref: 'goal' } }, alex))).toBe(409)
    expect(
      await status(
        svc.pin(
          'acme',
          { anchor: { kind: 'stream', ref: 'z' }, intentionSource: planSource, parent: 'goal://none' },
          alex
        )
      )
    ).toBe(400)
    const elsewhere = await svc.pin(
      'other',
      { anchor: { kind: 'thread', ref: 't' }, intentionSource: { kind: 'thread', ref: 't' } },
      alex
    )
    expect(
      await status(
        svc.pin(
          'acme',
          { anchor: { kind: 'stream', ref: 'z' }, intentionSource: planSource, parent: elsewhere.id },
          alex
        )
      )
    ).toBe(400)
    expect(
      await status(
        svc.pin('acme', { anchor: { kind: 'stream', ref: 'z' }, intentionSource: { kind: 'x' } as never }, alex)
      )
    ).toBe(400)
    expect(
      await status(svc.pin('acme', { anchor: { kind: 'x', ref: 'z' } as never, intentionSource: planSource }, alex))
    ).toBe(400)
  })

  it('unpin removes a stored item and refuses an id that has none', async () => {
    const g = await svc.pin(
      'acme',
      { anchor: { kind: 'thread', ref: 't' }, intentionSource: { kind: 'thread', ref: 't' } },
      alex
    )
    await svc.unpin(g.id, alex)
    expect((await svc.list('acme', open1())).map((v) => v.id)).toEqual([root])
    expect(await status(svc.unpin(g.id, alex))).toBe(404)
    expect(await status(svc.unpin(root, alex))).toBe(404)
  })

  it('a pinned goal survives a reload from the store', async () => {
    const g = await svc.pin(
      'acme',
      { anchor: { kind: 'thread', ref: 't' }, intentionSource: { kind: 'thread', ref: 't' }, targetConcepts: ['a.md'] },
      alex
    )
    const again = createGoalService({ store: createForgeGoalStore(createForgeMetaStore({ dir: tmp, connect: null })) })
    expect(await again.get(g.id, 'acme', open1())).toMatchObject({ targetConcepts: ['a.md'], createdBy: 'Alex' })
  })
})

describe('the guard: every GoalItem write is person only', () => {
  it('an agent, rethink or script actor, or a person with no name, gets 403 on each method and nothing is written', async () => {
    const g = await svc.pin(
      'acme',
      { anchor: { kind: 'thread', ref: 't' }, intentionSource: { kind: 'thread', ref: 't' } },
      alex
    )
    writes.length = 0
    for (const actor of NOT_PERSON) {
      expect(
        await status(svc.pin('acme', { anchor: { kind: 'stream', ref: 'n' }, intentionSource: planSource }, actor))
      ).toBe(403)
      expect(await status(svc.unpin(g.id, actor))).toBe(403)
      expect(await status(svc.setTargetConcepts(g.id, 'acme', ['a.md'], actor))).toBe(403)
      expect(await status(svc.setTargetConcepts(root, 'acme', ['a.md'], actor))).toBe(403)
      expect(await status(svc.setDriftVerdict(g.id, 'acme', 'confirmed', actor))).toBe(403)
      expect(await status(svc.setDriftVerdict(root, 'acme', 'dismissed', actor))).toBe(403)
    }
    expect(writes).toEqual([])
    expect(await svc.get(g.id, 'acme', open1())).toMatchObject({ targetConcepts: [] })
    expect((await svc.get(g.id, 'acme', open1()))?.driftVerdict).toBeUndefined()
  })

  it('the service has no method that writes an intention, and a stored item has no intention text or state', async () => {
    expect(Object.keys(svc).sort()).toEqual(
      ['get', 'history', 'list', 'pin', 'setDriftVerdict', 'setTargetConcepts', 'unpin', 'writeAssessment'].sort()
    )
    const g = await svc.pin('acme', { anchor: { kind: 'stream', ref: 'sub' }, intentionSource: planSource }, alex)
    expect(Object.keys((await store.getGoal(g.id))!).sort()).toEqual(
      ['anchor', 'createdAt', 'createdBy', 'id', 'intentionSource', 'membrane', 'targetConcepts'].sort()
    )
  })
})

describe('drift verdict: a person confirms or dismisses; a model cannot', () => {
  it('confirmed makes the goal drifted, dismissed does not, null clears it', async () => {
    const facts = open1()
    expect((await svc.get(root, 'acme', facts))?.status).toBe('on_track')
    const item = await svc.setDriftVerdict(root, 'acme', 'confirmed', alex)
    expect(item.driftVerdict).toEqual({ level: 'confirmed', at: '2026-10-20T00:00:00.000Z', basisHash: '' })
    expect((await svc.get(root, 'acme', facts))?.status).toBe('drifted')
    await svc.setDriftVerdict(root, 'acme', 'dismissed', alex)
    expect((await svc.get(root, 'acme', facts))?.status).toBe('on_track')
    await svc.setDriftVerdict(root, 'acme', null, alex)
    expect((await svc.get(root, 'acme', facts))?.driftVerdict).toBeUndefined()
  })

  it('stores the basisHash of the assessment the person judged', async () => {
    const written = await svc.writeAssessment(root, 'acme', open1(), ok)
    const item = await svc.setDriftVerdict(root, 'acme', 'confirmed', alex)
    expect(item.driftVerdict?.basisHash).toBe(written.basisHash)
    expect(written.basisHash).not.toBe('')
  })

  it('refuses a level that is neither confirmed, dismissed nor null (400), and an unknown pinned goal (404)', async () => {
    expect(await status(svc.setDriftVerdict(root, 'acme', 'likely' as never, alex))).toBe(400)
    expect(await status(svc.setDriftVerdict('goal://nope', 'acme', 'confirmed', alex))).toBe(404)
  })

  it('a model assessment cannot change the verdict, and a driftVerdict key is refused', async () => {
    await svc.setDriftVerdict(root, 'acme', 'confirmed', alex)
    const before = await store.getGoal(root)
    writes.length = 0
    const verdict = { level: 'dismissed', at: 'x', basisHash: 'h' }
    expect(await status(svc.writeAssessment(root, 'acme', open1(), { ...ok, driftVerdict: verdict }))).toBe(400)
    expect(writes).toEqual([])
    await svc.writeAssessment(root, 'acme', open1(), { ...ok, drift: { level: 'none', text: '', evidence: [] } })
    expect(writes).toEqual(['putAssessment'])
    expect(await store.getGoal(root)).toEqual(before)
    expect((await svc.get(root, 'acme', open1()))?.status).toBe('drifted')
  })
})

describe('changed hook: a person change to a goal item wakes the goal job', () => {
  it('fires for pin, set target concepts, drift verdict and unpin, never for a model assessment', async () => {
    const seen: string[] = []
    const hooked = createGoalService({ store, changed: (m) => seen.push(m) })
    const item = await hooked.pin(
      'acme',
      { anchor: { kind: 'stream', ref: 'goal' }, intentionSource: planSource },
      alex
    )
    expect(seen).toEqual(['acme'])
    await hooked.setTargetConcepts(item.id, 'acme', ['Login'], alex)
    await hooked.setDriftVerdict(item.id, 'acme', 'confirmed', alex)
    expect(seen).toEqual(['acme', 'acme', 'acme'])
    await hooked.writeAssessment(item.id, 'acme', open1(), ok)
    expect(seen).toHaveLength(3)
    await hooked.unpin(item.id, alex)
    expect(seen).toEqual(['acme', 'acme', 'acme', 'acme'])
  })

  it('does not fire for a refused change', async () => {
    const seen: string[] = []
    const hooked = createGoalService({ store, changed: (m) => seen.push(m) })
    await hooked.setTargetConcepts(root, 'acme', ['x'], { source: 'agent', by: 't' }).catch(() => undefined)
    expect(seen).toEqual([])
  })

  it('a hook that throws does not fail the change', async () => {
    const hooked = createGoalService({
      store,
      changed: () => {
        throw new Error('bus down')
      }
    })
    await expect(hooked.setTargetConcepts(root, 'acme', ['x'], alex)).resolves.toBeTruthy()
  })
})

describe('the model path: writeAssessment writes only the GoalAssessment', () => {
  it('refuses any key outside the assessment, an intention among them, and writes nothing', async () => {
    const base = { ...ok }
    for (const extra of [
      { intention: 'Take over' },
      { status: 'done' },
      { progressDone: 9 },
      { progressTotal: 9 },
      { progressBlocked: 0 },
      { basisHash: 'claimed' },
      { title: 'Mine' },
      { membrane: 'other' },
      { goal: 'goal://x' },
      { assessedAt: '2020-01-01T00:00:00.000Z' },
      { id: 'goal://x' },
      { intentionSource: planSource }
    ]) {
      expect(await status(svc.writeAssessment(root, 'acme', open1(), { ...base, ...extra }))).toBe(400)
    }
    expect(writes).toEqual([])
    await svc.writeAssessment(root, 'acme', open1(), base)
    expect(writes).toEqual(['putAssessment'])
    const view = await svc.get(root, 'acme', open1())
    expect(view?.assessment).toMatchObject({ goal: root, stateLine: 'Going well', confidence: 0.7 })
    expect(view).not.toHaveProperty('intention')
  })

  it('may claim none, possible or likely drift, never confirmed or dismissed', async () => {
    const base = { ...ok }
    for (const level of ['confirmed', 'dismissed']) {
      expect(
        await status(svc.writeAssessment(root, 'acme', open1(), { ...base, drift: { level, text: 't', evidence: [] } }))
      ).toBe(400)
    }
    const a = await svc.writeAssessment(root, 'acme', open1(), {
      ...base,
      drift: { level: 'likely', text: 't', evidence: ['e'] }
    })
    expect(a.drift?.level).toBe('likely')
  })

  it('drops a blank evidence ref instead of refusing the record, and still refuses a non-text one', async () => {
    const a = await svc.writeAssessment(root, 'acme', open1(), {
      ...ok,
      drift: { level: 'none', text: '', evidence: [''] },
      blockers: [{ text: 'Waits', evidence: [' ', 'e'] }]
    })
    expect(a.drift?.evidence).toEqual([])
    expect(a.blockers).toEqual([{ text: 'Waits', evidence: ['e'] }])
    expect(
      await status(svc.writeAssessment(root, 'acme', open1(), { ...ok, blockers: [{ text: 'x', evidence: [3] }] }))
    ).toBe(400)
  })

  it('refuses a goal that does not exist (404), a pinned one included after unpin', async () => {
    const g = await svc.pin(
      'acme',
      { anchor: { kind: 'thread', ref: 't' }, intentionSource: { kind: 'thread', ref: 't' } },
      alex
    )
    await svc.unpin(g.id, alex)
    expect(await status(svc.writeAssessment(g.id, 'acme', open1(), { ...ok }))).toBe(404)
    expect(await status(svc.writeAssessment('goal://nope', 'acme', open1(), { ...ok }))).toBe(404)
  })

  it('refuses long lines and a bad confidence', async () => {
    expect(await status(svc.writeAssessment(root, 'acme', open1(), { ...ok, stateLine: 'x'.repeat(141) }))).toBe(400)
    expect(await status(svc.writeAssessment(root, 'acme', open1(), { ...ok, stateText: 'x'.repeat(601) }))).toBe(400)
    expect(await status(svc.writeAssessment(root, 'acme', open1(), { ...ok, confidence: 2 }))).toBe(400)
  })
})

describe('the service fills the snapshot and the hash, never the model', () => {
  const nine = () =>
    graphOf(
      [
        ...[1, 2, 3, 4, 5].map((n) => pr(n, 'merged')),
        pr(6, 'open'),
        pr(7, 'open'),
        pr(8, 'open'),
        pr(9, 'open'),
        pr(20, 'open', [])
      ],
      [edge(8, 20), edge(9, 20)]
    )

  it('a model that sends status or a progress number gets 400 and nothing is written', async () => {
    for (const key of ['status', 'progressDone', 'progressTotal', 'progressBlocked', 'basisHash']) {
      const value = key === 'status' ? 'done' : key === 'basisHash' ? 'x' : 1
      expect(await status(svc.writeAssessment(root, 'acme', open1(), { ...ok, [key]: value }))).toBe(400)
    }
    expect(writes).toEqual([])
  })

  it('stores the hash and the snapshot that computeGoalState gives for the facts', async () => {
    const facts = { graph: nine(), decisions: [], changedConceptPages: new Set(['a.md']) }
    const expected = computeGoalState({ ...facts, goal: (await svc.list('acme', facts))[0]!, children: [] })
    const a = await svc.writeAssessment(root, 'acme', facts, ok)
    const view = (await svc.get(root, 'acme', facts))!
    expect(a.basisHash).toBe(view.basisHash)
    expect(a.basisHash).toBe(expected.basisHash)
    expect(a).toMatchObject({
      id: expect.stringMatching(/^goal-assessment:\/\/[0-9a-f-]{36}$/),
      goal: root,
      membrane: 'acme',
      title: 'goal',
      status: 'blocked',
      progressDone: 5,
      progressTotal: 9,
      progressBlocked: 2,
      assessedAt: '2026-10-20T00:00:00.000Z'
    })
    expect(a.basisHash).not.toBe((await svc.get(root, 'acme', open1()))!.basisHash)
  })

  it('refuses a goal of another membrane (404)', async () => {
    const g = await svc.pin(
      'acme',
      { anchor: { kind: 'thread', ref: 't' }, intentionSource: { kind: 'thread', ref: 't' } },
      alex
    )
    writes.length = 0
    expect(await status(svc.writeAssessment(g.id, 'other', open1(), ok))).toBe(404)
    expect(writes).toEqual([])
  })
})

describe('history: assessments are append-only, the newest is the current state', () => {
  let clock: number
  let timed: GoalService
  beforeEach(() => {
    clock = Date.parse('2026-10-20T00:00:00Z')
    timed = createGoalService({ store, now: () => clock })
  })
  const tick = () => (clock += 60_000)

  it('each write is a new record; get joins the newest; history lists all, newest first', async () => {
    const a = await timed.writeAssessment(root, 'acme', open1(), { ...ok, stateLine: 'First' })
    tick()
    const merged = { graph: graphOf([pr(1, 'merged')]), decisions: [] }
    const b = await timed.writeAssessment(root, 'acme', merged, { ...ok, stateLine: 'Second' })
    expect(b.id).not.toBe(a.id)
    expect(b).toMatchObject({ status: 'done', progressDone: 1, progressTotal: 1 })
    expect(a).toMatchObject({ status: 'on_track', progressDone: 0, progressTotal: 1 })
    expect((await timed.get(root, 'acme', merged))?.assessment).toEqual(b)
    expect((await timed.list('acme', merged))[0]!.assessment).toEqual(b)
    expect(await timed.history('acme', {})).toEqual([b, a])
    expect(await store.getAssessment(root)).toEqual(b)
  })

  it('filters by goal, pages with an exclusive before cursor, and keeps to its membrane', async () => {
    const other = await timed.pin(
      'acme',
      { anchor: { kind: 'thread', ref: 't' }, intentionSource: { kind: 'thread', ref: 't' } },
      alex
    )
    const a = await timed.writeAssessment(root, 'acme', open1(), ok)
    tick()
    const b = await timed.writeAssessment(other.id, 'acme', open1(), ok)
    tick()
    const c = await timed.writeAssessment(root, 'acme', open1(), ok)
    expect(b.title).toBe('t')
    expect(await timed.history('acme', { goal: root })).toEqual([c, a])
    expect(await timed.history('acme', { goal: other.id })).toEqual([b])
    expect(await timed.history('acme', { limit: 2 })).toEqual([c, b])
    expect(await timed.history('acme', { before: c.assessedAt })).toEqual([b, a])
    expect(await timed.history('acme', { before: a.assessedAt })).toEqual([])
    expect(await timed.history('home', {})).toEqual([])
  })

  it('bounds the limit and refuses a bad cursor or limit (400)', async () => {
    for (let i = 0; i < 60; i++) {
      tick()
      await timed.writeAssessment(root, 'acme', open1(), ok)
    }
    expect(await timed.history('acme', {})).toHaveLength(ASSESSMENT_DEFAULT_LIMIT)
    expect(await timed.history('acme', { limit: 1000 })).toHaveLength(60)
    expect(await status(timed.history('acme', { before: 'yesterday' }))).toBe(400)
    expect(await status(timed.history('acme', { limit: -1 }))).toBe(400)
    expect(await status(timed.history('acme', { limit: 1.5 }))).toBe(400)
  })

  it('unpin keeps the assessment history of the goal readable', async () => {
    const g = await timed.pin(
      'acme',
      { anchor: { kind: 'thread', ref: 't' }, intentionSource: { kind: 'thread', ref: 't' } },
      alex
    )
    const a = await timed.writeAssessment(g.id, 'acme', open1(), ok)
    tick()
    const b = await timed.writeAssessment(g.id, 'acme', open1(), { ...ok, stateLine: 'Later' })
    await timed.unpin(g.id, alex)
    expect(await timed.history('acme', { goal: g.id })).toEqual([b, a])
    expect(await timed.history('acme', {})).toEqual([b, a])
    // Pinned again, the card joins no old record by mistake: a new pin is a new goal id.
    expect((await timed.list('acme', open1())).map((v) => v.id)).toEqual([root])
  })

  it('history reaches back after a restart from the store', async () => {
    const a = await timed.writeAssessment(root, 'acme', open1(), ok)
    const again = createGoalService({ store: createForgeGoalStore(createForgeMetaStore({ dir: tmp, connect: null })) })
    expect(await again.history('acme', {})).toEqual([a])
  })

  it('history is read only: it writes nothing', async () => {
    await timed.writeAssessment(root, 'acme', open1(), ok)
    writes.length = 0
    await timed.history('acme', {})
    expect(writes).toEqual([])
  })
})

describe('state is computed on read, never stored', () => {
  const nine = () =>
    graphOf(
      [
        ...[1, 2, 3, 4, 5].map((n) => pr(n, 'merged')),
        pr(6, 'open'),
        pr(7, 'open'),
        pr(8, 'open'),
        pr(9, 'open'),
        pr(20, 'open', [])
      ],
      [edge(8, 20), edge(9, 20)]
    )

  it('9 leaves, 5 done, 2 blocked: blocked, 5/9, 2 blockers; reading writes nothing', async () => {
    const view = await svc.get(root, 'acme', { graph: nine(), decisions: [] })
    expect(view).toMatchObject({ status: 'blocked', progressDone: 5, progressTotal: 9, progressBlocked: 2 })
    expect(view?.blockers).toHaveLength(2)
    expect(writes).toEqual([])
  })

  it('the next read sees the new graph', async () => {
    expect((await svc.get(root, 'acme', open1()))?.status).toBe('on_track')
    const merged = { graph: graphOf([pr(1, 'merged')]), decisions: [] }
    expect((await svc.get(root, 'acme', merged))?.status).toBe('done')
  })

  it('Behind: no assessment, or an assessment of other concept facts; a PR change alone is not behind', async () => {
    const before = (await svc.get(root, 'acme', open1()))!
    expect(goalMarkers({ assessment: before.assessment, currentHash: before.basisHash }).behind).toBe(true)
    await svc.writeAssessment(root, 'acme', open1(), ok)
    const merged = (await svc.get(root, 'acme', { graph: graphOf([pr(1, 'merged')]), decisions: [] }))!
    expect(goalMarkers({ assessment: merged.assessment, currentHash: merged.basisHash }).behind).toBe(false)
    const concepts = (await svc.get(root, 'acme', { ...open1(), changedConceptPages: new Set(['a.md']) }))!
    expect(goalMarkers({ assessment: concepts.assessment, currentHash: concepts.basisHash }).behind).toBe(true)
  })
})

// ── fixtures ─────────────────────────────────────────────────────────

const R = 'acme-labs/widget'
const nid = (n: number) => `github:github.com/${R}#${n}`
function pr(n: number, state: WorkNode['state'], ws: string[] = ['goal']): WorkNode {
  return {
    id: nid(n),
    kind: 'change',
    forge: 'github',
    state,
    title: `PR ${n}`,
    zone: 'present',
    assignees: [],
    reviewers: [],
    labels: [],
    workstreams: ws,
    repo: R,
    number: n,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z'
  }
}
const edge = (from: number, to: number) => ({
  from: nid(from),
  to: nid(to),
  kind: 'depends-on' as const,
  dashed: false,
  source: 'sync' as const
})
/** Streams in `ids` order; `sub` sits under `goal`, every other stream is a root. */
function graphOf(nodes: WorkNode[], edges: ReturnType<typeof edge>[] = [], ids = ['goal']) {
  const workstreams: WorkStream[] = ids.map((s) => ({
    id: s,
    name: s,
    membrane: 'acme',
    memberCount: 0,
    status: 'active',
    ...(s === 'sub' ? { parentId: 'goal' } : {})
  }))
  return { nodes, edges, workstreams }
}
