import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WorkNode, WorkStream } from '@sovereign/core'
import { createForgeGoalStore, createForgeMetaStore } from '@sovereign/tasks'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGoalRouter, mountGoalRoutes } from './goal-routes.js'
import { createGoalRunner } from './goal-job.js'
import { readGoalCards, goalCardOf, type GoalReadDeps } from './goal-read.js'
import { createGoalService, type GoalService } from './goal-service.js'
import type { GoalReadFacts } from './goal-state.js'

const stream = (id: string, name: string): WorkStream => ({
  id,
  name,
  membrane: 'acme',
  memberCount: 0,
  status: 'active'
})
const leaf = (n: number, ws: string): WorkNode => ({
  id: `github:github.com/acme-labs/widget#${n}`,
  kind: 'change',
  forge: 'github',
  state: 'open',
  title: `Item ${n}`,
  zone: 'present',
  assignees: [],
  reviewers: [],
  labels: [],
  workstreams: [ws],
  repo: 'acme-labs/widget',
  number: n,
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T00:00:00Z'
})

let tmp: string
let goals: GoalService
let intentionText: string
let wake: ReturnType<typeof vi.fn<(membrane: string) => void>>
let app: express.Express

const facts = async (): Promise<GoalReadFacts> => ({
  graph: {
    nodes: [leaf(1, 'a'), leaf(2, 'b')],
    edges: [],
    workstreams: [stream('a', 'Login'), stream('b', 'Reports')]
  },
  decisions: []
})
const deps = (): GoalReadDeps => ({
  goals,
  facts,
  intention: { read: async (source) => ({ text: intentionText, source }) },
  log: () => undefined
})
const output = (n: number) => ({
  stateLine: `Run ${n}.`,
  stateText: 'Two parts remain.',
  drift: { level: 'none', text: '', evidence: [] },
  openQuestions: [],
  blockers: [],
  confidence: 0.9
})
const assess = async (id: string, n: number) => {
  const read = await readGoalCards(deps(), 'acme')
  const card = read.cards.find((c) => c.view.id === id)!
  await goals.writeAssessment(id, 'acme', card.facts, output(n))
}
const pass = (_req: any, _res: any, next: () => void) => next()

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-routes-'))
  goals = createGoalService({ store: createForgeGoalStore(createForgeMetaStore({ dir: tmp, connect: null })) })
  intentionText = 'Let people sign in.'
  wake = vi.fn<(membrane: string) => void>()
  app = express()
  app.use(
    createGoalRouter(
      {
        history: (m, q) => goals.history(m, q),
        cards: async (m) => (await readGoalCards(deps(), m)).cards.map(goalCardOf),
        wake
      },
      pass
    )
  )
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('GET /api/goals', () => {
  it('lists the cards with the intention and the Behind marker', async () => {
    const res = await request(app).get('/api/goals').query({ membrane: 'acme' })
    expect(res.status).toBe(200)
    expect(res.body.map((c: any) => c.title)).toEqual(['Login', 'Reports'])
    expect(res.body[0].intention).toMatchObject({ text: 'Let people sign in.', source: { kind: 'stream', ref: 'a' } })
    expect(res.body.map((c: any) => c.behind)).toEqual([true, true])

    await assess('goal://stream/a', 1)
    const after = await request(app).get('/api/goals').query({ membrane: 'acme' })
    expect(after.body.map((c: any) => c.behind)).toEqual([false, true])
    expect(after.body[0].assessment.stateLine).toBe('Run 1.')

    intentionText = 'Let people sign in with a passkey.'
    const edited = await request(app).get('/api/goals').query({ membrane: 'acme' })
    expect(edited.body.map((c: any) => c.behind)).toEqual([true, true])
  })

  it('needs a membrane', async () => {
    expect((await request(app).get('/api/goals')).status).toBe(400)
  })
})

describe('GET /api/goals/:id', () => {
  it('returns one card by its encoded id, and 404 for an unknown goal', async () => {
    const res = await request(app)
      .get(`/api/goals/${encodeURIComponent('goal://stream/b')}`)
      .query({ membrane: 'acme' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: 'goal://stream/b', title: 'Reports', behind: true })
    expect(res.body.intention.text).toBe('Let people sign in.')

    const none = await request(app)
      .get(`/api/goals/${encodeURIComponent('goal://stream/zzz')}`)
      .query({ membrane: 'acme' })
    expect(none.status).toBe(404)
  })
})

describe('GET /api/goals/history', () => {
  it('pages the records newest first, and filters by goal', async () => {
    await assess('goal://stream/a', 1)
    await new Promise((r) => setTimeout(r, 5))
    await assess('goal://stream/b', 2)
    await new Promise((r) => setTimeout(r, 5))
    await assess('goal://stream/a', 3)

    const first = await request(app).get('/api/goals/history').query({ membrane: 'acme', limit: 2 })
    expect(first.status).toBe(200)
    expect(first.body.map((r: any) => r.stateLine)).toEqual(['Run 3.', 'Run 2.'])
    const next = await request(app)
      .get('/api/goals/history')
      .query({ membrane: 'acme', limit: 2, before: first.body[1].assessedAt })
    expect(next.body.map((r: any) => r.stateLine)).toEqual(['Run 1.'])

    const one = await request(app).get('/api/goals/history').query({ membrane: 'acme', goal: 'goal://stream/b' })
    expect(one.body.map((r: any) => r.stateLine)).toEqual(['Run 2.'])
  })

  it('refuses a bad limit and a bad date with 400', async () => {
    expect((await request(app).get('/api/goals/history').query({ membrane: 'acme', limit: 'x' })).status).toBe(400)
    expect((await request(app).get('/api/goals/history').query({ membrane: 'acme', limit: 0 })).status).toBe(400)
    expect((await request(app).get('/api/goals/history').query({ membrane: 'acme', before: 'soon' })).status).toBe(400)
    expect((await request(app).get('/api/goals/history')).status).toBe(400)
  })
})

describe('POST /api/goals/refresh', () => {
  it('wakes the trigger once for the membrane and does nothing else', async () => {
    const res = await request(app).post('/api/goals/refresh').query({ membrane: 'acme' })
    expect(res.status).toBe(202)
    expect(wake).toHaveBeenCalledTimes(1)
    expect(wake).toHaveBeenCalledWith('acme')
    expect(await goals.history('acme')).toEqual([])
  })

  it('needs a membrane', async () => {
    expect((await request(app).post('/api/goals/refresh')).status).toBe(400)
    expect(wake).not.toHaveBeenCalled()
  })
})

describe('routes are read-only', () => {
  it('has no write route: pin, unpin, target concepts, drift verdict and seen answer 404', async () => {
    const id = encodeURIComponent('goal://stream/a')
    for (const [method, url] of [
      ['post', '/api/goals'],
      ['post', '/api/goals/pin'],
      ['delete', `/api/goals/${id}`],
      ['put', `/api/goals/${id}`],
      ['patch', `/api/goals/${id}`],
      ['post', `/api/goals/${id}/target-concepts`],
      ['put', `/api/goals/${id}/target-concepts`],
      ['post', `/api/goals/${id}/drift-verdict`],
      ['post', '/api/goals/seen']
    ] as const)
      expect((await (request(app) as any)[method](url).query({ membrane: 'acme' })).status, `${method} ${url}`).toBe(
        404
      )
    expect(await goals.list('acme', await facts())).toHaveLength(2)
  })
})

describe('mountGoalRoutes', () => {
  const wiring = () => ({ history: async () => [], cards: async () => [], wake })

  it('mounts the routes when the job exists', async () => {
    const a = express()
    mountGoalRoutes(a, wiring(), pass)
    expect((await request(a).get('/api/goals').query({ membrane: 'acme' })).status).toBe(200)
  })

  it('mounts nothing when goals.enabled is false (no job)', async () => {
    const a = express()
    mountGoalRoutes(a, undefined, pass)
    expect((await request(a).get('/api/goals').query({ membrane: 'acme' })).status).toBe(404)
    expect((await request(a).get('/api/goals/history').query({ membrane: 'acme' })).status).toBe(404)
    expect((await request(a).post('/api/goals/refresh').query({ membrane: 'acme' })).status).toBe(404)
  })
})

describe('job and route agree on Behind', () => {
  it('the route marks exactly the goals the job writes, and none after the write', async () => {
    const runner = createGoalRunner({
      ...deps(),
      goals,
      visibility: () => 'shared',
      endpoints: () => ({ cloud: { baseUrl: 'https://api.example/v1', local: false } }),
      config: () => ({
        enabled: true,
        tokenBudget: 100_000,
        maxOutputTokens: 1_500,
        localModel: { endpoint: 'cloud', model: 'm' },
        sharedModel: { endpoint: 'cloud', model: 'big' }
      }),
      model: { complete: async () => ({ text: JSON.stringify(output(1)), tokens: 10 }) }
    })
    await assess('goal://stream/a', 0)
    const before = await request(app).get('/api/goals').query({ membrane: 'acme' })
    expect(before.body.map((c: any) => c.behind)).toEqual([false, true])
    const report = await runner.run('acme')
    expect(report.goals.map((g) => [g.goalId, g.outcome])).toEqual([
      ['goal://stream/a', 'current'],
      ['goal://stream/b', 'written']
    ])
    const after = await request(app).get('/api/goals').query({ membrane: 'acme' })
    expect(after.body.map((c: any) => c.behind)).toEqual([false, false])
  })
})
