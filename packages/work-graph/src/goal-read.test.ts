import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WorkNode, WorkStream } from '@sovereign/core'
import { createForgeGoalStore, createForgeMetaStore } from '@sovereign/tasks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readGoalCards, type GoalReadDeps } from './goal-read.js'
import { createGoalRunner } from './goal-job.js'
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
let intentionText: string | undefined
let intentionFails: boolean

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
  intention: {
    read: async (source) => {
      if (intentionFails) throw new Error('source unreachable')
      return intentionText ? { text: intentionText, source } : undefined
    }
  },
  log: () => undefined
})

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-read-'))
  goals = createGoalService({ store: createForgeGoalStore(createForgeMetaStore({ dir: tmp, connect: null })) })
  intentionText = 'Let people sign in.'
  intentionFails = false
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('readGoalCards', () => {
  it('joins each goal with its live intention and marks every goal with no assessment as Behind', async () => {
    const read = await readGoalCards(deps(), 'acme')
    expect(read.cards.map((c) => c.view.title)).toEqual(['Login', 'Reports'])
    expect(read.cards.every((c) => c.behind)).toBe(true)
    expect(read.cards[0]!.intention?.text).toBe('Let people sign in.')
    expect(read.cards[0]!.view.intentionSource).toEqual({ kind: 'stream', ref: 'a' })
  })

  it('keeps a goal whose intention cannot be read, flagged unread, with no intention', async () => {
    intentionFails = true
    const read = await readGoalCards(deps(), 'acme')
    expect(read.cards.map((c) => c.unread)).toEqual([true, true])
    expect(read.cards[0]!.intention).toBeUndefined()
  })

  it('gives the same Behind as the job: a goal the job just wrote is not Behind, and an edit to its intention is', async () => {
    const out = {
      stateLine: 'On course.',
      stateText: 'Two parts remain.',
      drift: { level: 'none', text: '', evidence: [] },
      openQuestions: [],
      blockers: [],
      confidence: 0.9
    }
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
      model: { complete: async () => ({ text: JSON.stringify(out), tokens: 10 }) }
    })
    const report = await runner.run('acme')
    expect(report.goals.map((g) => g.outcome)).toEqual(['written', 'written'])

    const after = await readGoalCards(deps(), 'acme')
    expect(after.cards.map((c) => c.behind)).toEqual([false, false])
    expect(after.cards[0]!.view.assessment?.stateLine).toBe('On course.')

    intentionText = 'Let people sign in with a passkey.'
    const edited = await readGoalCards(deps(), 'acme')
    expect(edited.cards.map((c) => c.behind)).toEqual([true, true])
    const rerun = await runner.run('acme')
    expect(rerun.goals.map((g) => g.outcome)).toEqual(['written', 'written'])
  })
})
