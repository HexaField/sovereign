import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { WorkNode, WorkStream } from '@sovereign/core'
import { createForgeGoalStore, createForgeMetaStore } from '@sovereign/tasks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createGoalRunner, passSummary, type GoalJobConfig } from './goal-job.js'
import type { GoalEndpoints, GoalModelPort, GoalModelRequest, GoalVisibility } from './goal-model.js'
import { createGoalService, type GoalService } from './goal-service.js'
import type { GoalReadFacts } from './goal-state.js'
import type { ConceptImpactPort } from './goal-concepts.js'

const R = 'acme-labs/widget'
const person = { source: 'person' as const, person: 'Alex' }
const stream = (id: string, name: string): WorkStream => ({
  id,
  name,
  membrane: 'acme',
  memberCount: 0,
  status: 'active'
})
const leaf = (n: number, ws: string, state: WorkNode['state'] = 'open'): WorkNode => ({
  id: `github:github.com/${R}#${n}`,
  kind: 'change',
  forge: 'github',
  state,
  title: `Item ${n}`,
  zone: 'present',
  assignees: [],
  reviewers: [],
  labels: [],
  workstreams: [ws],
  repo: R,
  number: n,
  createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T00:00:00Z'
})

const endpoints: GoalEndpoints = {
  studio: { baseUrl: 'http://studio.example:8090/v1', local: true },
  cloud: { baseUrl: 'https://api.example/v1', local: false }
}
const baseConfig: GoalJobConfig = {
  enabled: true,
  tokenBudget: 100_000,
  maxOutputTokens: 1_500,
  localModel: { endpoint: 'studio', model: 'qwen4' },
  sharedModel: { endpoint: 'cloud', model: 'big' }
}

const good = {
  stateLine: 'Sign-in is half built and on course.',
  stateText: 'The login work covers the core path. Two parts remain. Nothing blocks it.',
  drift: { level: 'none', text: '', evidence: [] },
  openQuestions: [],
  blockers: [],
  confidence: 0.9
}

interface Fake extends GoalModelPort {
  calls: GoalModelRequest[]
  reply: (req: GoalModelRequest) => string | Error
  tokens: number
}
function fakeModel(): Fake {
  const f: Fake = {
    calls: [],
    tokens: 500,
    reply: () => JSON.stringify(good),
    async complete(req) {
      f.calls.push(req)
      const r = f.reply(req)
      if (r instanceof Error) throw r
      return { text: r, tokens: f.tokens }
    }
  }
  return f
}

let tmp: string
let goals: GoalService
let model: Fake
let config: GoalJobConfig
let visibility: GoalVisibility | undefined
let nodes: WorkNode[]
let concepts: ConceptImpactPort | undefined
let intentionText: string | undefined
let intentionFails = false

const facts = async (): Promise<GoalReadFacts> => ({
  graph: { nodes, edges: [], workstreams: [stream('a', 'Login'), stream('b', 'Reports')] },
  decisions: []
})

function runner(over: Partial<Parameters<typeof createGoalRunner>[0]> = {}) {
  return createGoalRunner({
    goals,
    facts,
    intention: {
      read: async (source) => {
        if (intentionFails) throw new Error('source unreachable')
        return intentionText ? { text: intentionText, source } : undefined
      }
    },
    concepts,
    visibility: () => visibility,
    endpoints: () => endpoints,
    config: () => config,
    model,
    log: () => undefined,
    ...over
  })
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-job-'))
  goals = createGoalService({ store: createForgeGoalStore(createForgeMetaStore({ dir: tmp, connect: null })) })
  model = fakeModel()
  config = { ...baseConfig }
  visibility = 'shared'
  nodes = [leaf(1, 'a'), leaf(2, 'a'), leaf(3, 'b')]
  concepts = undefined
  intentionText = 'Let people sign in.'
  intentionFails = false
})
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

const records = async () => goals.history('acme')

describe('passSummary', () => {
  const entry = (outcome: 'written' | 'failed' | 'unchanged', reason?: string) => ({
    goalId: 'g',
    title: 't',
    outcome,
    ...(reason ? { reason } : {})
  })
  it('is undefined when nothing failed', () => {
    expect(passSummary('m', [entry('written'), entry('unchanged')])).toBeUndefined()
  })
  it('counts outcomes and lists the first three distinct reasons, then how many more', () => {
    const line = passSummary('m', [
      entry('written'),
      entry('failed', 'r1'),
      entry('failed', 'r1'),
      entry('failed', 'r2'),
      entry('failed', 'r3'),
      entry('failed', 'r4'),
      entry('failed', 'r5')
    ])
    expect(line).toBe('m: written 1, failed 6. Reasons: r1; r2; r3 (and 2 more)')
  })
})

describe('goal-state job', () => {
  it('writes one record for each Behind goal, and none for a goal that is not Behind', async () => {
    const first = await runner().run('acme')
    expect(first.status).toBe('done')
    expect(model.calls).toHaveLength(2)
    expect(await records()).toHaveLength(2)
    expect(first.goals.map((g) => g.outcome).sort()).toEqual(['written', 'written'])

    const second = await runner().run('acme')
    expect(model.calls).toHaveLength(2) // no new call
    expect(second.goals.map((g) => g.outcome)).toEqual(['current', 'current'])
    expect(await records()).toHaveLength(2)
  })

  it('calls `written` once for each record it appends, and for no other outcome', async () => {
    const written: string[] = []
    const r = runner({ written: (m, id) => void written.push(`${m}:${id}`) })
    await r.run('acme')
    expect([...written].sort()).toEqual(['acme:goal://stream/a', 'acme:goal://stream/b'])
    await r.run('acme')
    expect(written).toHaveLength(2)
  })

  it('runs only the goal whose concepts changed', async () => {
    await runner().run('acme')
    await goals.setTargetConcepts('goal://stream/a', 'acme', ['auth/login'], person)
    const r = await runner().run('acme')
    expect(model.calls).toHaveLength(3)
    expect(r.goals.find((g) => g.goalId === 'goal://stream/a')?.outcome).toBe('written')
    expect(r.goals.find((g) => g.goalId === 'goal://stream/b')?.outcome).toBe('current')
  })

  it('runs a goal again when the text of its intention changes, and not before', async () => {
    await runner().run('acme')
    expect(model.calls).toHaveLength(2)
    await runner().run('acme')
    expect(model.calls).toHaveLength(2)

    intentionText = 'Let people sign in with a passkey.'
    const r = await runner().run('acme')
    expect(model.calls).toHaveLength(4)
    expect(r.goals.map((g) => g.outcome)).toEqual(['written', 'written'])
    expect(model.calls[2]!.prompt).toContain('with a passkey')

    const again = await runner().run('acme')
    expect(again.goals.map((g) => g.outcome)).toEqual(['current', 'current'])
  })

  it('skips a goal whose intention cannot be read, and runs nothing again when the read works', async () => {
    await runner().run('acme')
    expect(model.calls).toHaveLength(2)

    intentionFails = true
    const r = await runner().run('acme')
    expect(r.goals.map((g) => g.outcome)).toEqual(['unread', 'unread'])
    expect(model.calls).toHaveLength(2)

    intentionFails = false
    const again = await runner().run('acme')
    expect(again.goals.map((g) => g.outcome)).toEqual(['current', 'current'])
    expect(model.calls).toHaveLength(2)
  })

  it('does not run a goal again when a leaf or PR state changes', async () => {
    await runner().run('acme')
    nodes = [leaf(1, 'a', 'merged'), leaf(2, 'a'), leaf(3, 'b', 'merged')]
    await runner().run('acme')
    expect(model.calls).toHaveLength(2)
  })

  it('sends the system prompt and the rendered fact sheet in one turn', async () => {
    await runner().run('acme')
    const req = model.calls[0]!
    expect(req.system).toMatch(/Do not list events/)
    expect(req.system).toMatch(/Cite evidence only by the refs/)
    expect(req.prompt).toContain('Let people sign in.')
    expect(req.prompt).toContain(nodes[0]!.id)
    expect(req.maxOutputTokens).toBe(1_500)
  })

  it('reads the prompt from the configured file, on every run', async () => {
    const file = path.join(tmp, 'prompt.md')
    fs.writeFileSync(file, 'Custom prompt. Return JSON.')
    config = { ...config, promptFile: file }
    await runner().run('acme')
    expect(model.calls[0]!.system).toBe('Custom prompt. Return JSON.')
  })

  it('falls back to the shipped prompt when the file cannot be read', async () => {
    config = { ...config, promptFile: path.join(tmp, 'missing.md') }
    await runner().run('acme')
    expect(model.calls[0]!.system).toMatch(/Do not list events/)
  })

  describe('model routing', () => {
    it('runs a private membrane on the local model', async () => {
      visibility = 'private'
      const r = await runner().run('acme')
      expect(r.route).toBe('local')
      expect(model.calls.map((c) => c.target.endpoint)).toEqual(['studio', 'studio'])
      expect(model.calls.every((c) => c.target.local)).toBe(true)
    })

    it('runs a shared membrane on the shared model', async () => {
      visibility = 'shared'
      await runner().run('acme')
      expect(model.calls.map((c) => c.target.endpoint)).toEqual(['cloud', 'cloud'])
    })

    it('skips a private membrane with no local model, and says why. It never falls back to cloud', async () => {
      visibility = 'private'
      config = { ...config, localModel: undefined }
      const r = await runner().run('acme')
      expect(r.status).toBe('skipped')
      expect(r.skipped?.reason).toBe('no-local-model')
      expect(r.skipped?.text).toMatch(/private/i)
      expect(model.calls).toHaveLength(0)
      expect(await records()).toHaveLength(0)
    })

    it('skips a private membrane whose local model sits on a cloud endpoint', async () => {
      visibility = 'private'
      config = { ...config, localModel: { endpoint: 'cloud', model: 'big' } }
      const r = await runner().run('acme')
      expect(r.skipped?.reason).toBe('endpoint-not-local')
      expect(model.calls).toHaveLength(0)
    })

    it('treats a membrane of unknown visibility as private', async () => {
      visibility = undefined
      config = { ...config, localModel: undefined }
      expect((await runner().run('acme')).skipped?.reason).toBe('no-local-model')
      expect(model.calls).toHaveLength(0)
    })

    it('does nothing when goals are off', async () => {
      config = { ...config, enabled: false }
      const r = await runner().run('acme')
      expect(r.skipped?.reason).toBe('disabled')
      expect(model.calls).toHaveLength(0)
    })
  })

  describe('output checks', () => {
    it('writes nothing when the output cites a ref that is not in the fact sheet', async () => {
      model.reply = () =>
        JSON.stringify({ ...good, drift: { level: 'possible', text: 'Moved.', evidence: ['github:acme/other#99'] } })
      const r = await runner().run('acme')
      expect(await records()).toHaveLength(0)
      expect(r.goals.every((g) => g.outcome === 'failed')).toBe(true)
      expect(r.goals[0]!.reason).toMatch(/unknown-evidence/)
    })

    it('writes nothing when the text is not JSON', async () => {
      model.reply = () => 'I think the goal is fine.'
      const r = await runner().run('acme')
      expect(await records()).toHaveLength(0)
      expect(r.goals[0]).toMatchObject({ outcome: 'failed', reason: expect.stringMatching(/not JSON/) })
    })

    it('reads JSON that sits in a code fence', async () => {
      model.reply = () => '```json\n' + JSON.stringify(good) + '\n```'
      await runner().run('acme')
      expect(await records()).toHaveLength(2)
    })

    it('writes nothing when the model is unsure', async () => {
      model.reply = () => JSON.stringify({ ...good, confidence: 0.3 })
      const r = await runner().run('acme')
      expect(await records()).toHaveLength(0)
      expect(r.goals[0]!.reason).toMatch(/unsure/)
    })

    it('writes nothing when the text is an event list', async () => {
      model.reply = () =>
        JSON.stringify({
          ...good,
          stateText: `Merged ${R}#1 on 2026-10-01 and ${R}#2 on 2026-10-02.`
        })
      await runner().run('acme')
      expect(await records()).toHaveLength(0)
    })

    it('writes nothing when the model sends a key it may not (a status)', async () => {
      model.reply = () => JSON.stringify({ ...good, status: 'done' })
      const r = await runner().run('acme')
      expect(await records()).toHaveLength(0)
      expect(r.goals[0]!.outcome).toBe('failed')
    })

    it('does not ask again for the same facts after a bad output, and asks again when the concepts change', async () => {
      model.reply = () => 'no json'
      const job = runner() // the memo lives in the runner
      await job.run('acme')
      expect(model.calls).toHaveLength(2)
      const again = await job.run('acme')
      expect(model.calls).toHaveLength(2)
      expect(again.goals.map((g) => g.outcome)).toEqual(['unchanged', 'unchanged'])
      await goals.setTargetConcepts('goal://stream/a', 'acme', ['auth'], person)
      await job.run('acme')
      expect(model.calls).toHaveLength(3)
    })

    it('logs one line for a pass with failures: counts by outcome and the first distinct reasons', async () => {
      const lines: string[] = []
      model.reply = () => JSON.stringify({ ...good, confidence: 0.2 })
      const job = runner({ log: (m) => lines.push(m) })
      await job.run('acme')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('acme')
      expect(lines[0]).toContain('failed 2')
      // Two goals fail for the same reason: it shows once.
      expect(lines[0]!.match(/unsure: confidence 0\.2/g)).toHaveLength(1)
      // The next pass finds only `unchanged`, which is no new failure: no line.
      await job.run('acme')
      expect(lines).toHaveLength(1)
    })

    it('names each distinct reason of a pass', async () => {
      const lines: string[] = []
      let n = 0
      model.reply = () => JSON.stringify({ ...good, confidence: 0.1 + 0.1 * n++ })
      nodes = [leaf(1, 'a'), leaf(2, 'b')]
      await runner({ log: (m) => lines.push(m) }).run('acme')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(/failed 2/)
      expect(lines[0]).toContain('confidence 0.1')
      expect(lines[0]).toContain('confidence 0.2')
    })

    it('logs nothing for a pass in which every goal is written', async () => {
      const lines: string[] = []
      await runner({ log: (m) => lines.push(m) }).run('acme')
      expect(lines).toEqual([])
    })

    it('asks again after a model error, which cost nothing to keep', async () => {
      model.reply = () => new Error('connection refused')
      const r = await runner().run('acme')
      expect(r.goals.every((g) => g.outcome === 'failed')).toBe(true)
      expect(r.goals[0]!.reason).toMatch(/connection refused/)
      model.reply = () => JSON.stringify(good)
      await runner().run('acme')
      expect(await records()).toHaveLength(2)
    })
  })

  describe('token budget', () => {
    it('does not start a call that would pass the budget', async () => {
      config = { ...config, tokenBudget: 50 }
      const r = await runner().run('acme')
      expect(model.calls).toHaveLength(0)
      expect(r.goals.every((g) => g.outcome === 'budget')).toBe(true)
      expect(r.tokens).toBe(0)
    })

    it('counts the tokens each reply used and stops when the next call would pass the budget', async () => {
      model.tokens = 4_300
      config = { ...config, tokenBudget: 5_000, maxOutputTokens: 500 }
      const r = await runner().run('acme')
      expect(model.calls).toHaveLength(1)
      expect(r.tokens).toBe(4_300)
      expect(r.goals.map((g) => g.outcome).sort()).toEqual(['budget', 'written'])
      // The goal that waited is still Behind: the next run takes it.
      config = { ...config, tokenBudget: 100_000 }
      await runner().run('acme')
      expect(await records()).toHaveLength(2)
    })

    it('counts the tokens of a reply that failed the check', async () => {
      model.reply = () => 'no json'
      model.tokens = 4_300
      config = { ...config, tokenBudget: 5_000, maxOutputTokens: 500 }
      const r = await runner().run('acme')
      expect(r.tokens).toBe(4_300)
      expect(model.calls).toHaveLength(1)
    })
  })

  describe('concept facts', () => {
    const merged = (n: number, ws: string) => leaf(n, ws, 'merged')

    it('runs a goal again when merged work changes concept pages', async () => {
      nodes = [merged(1, 'a'), leaf(2, 'a'), leaf(3, 'b')]
      let pages: string[] = ['auth']
      concepts = { changedPages: async () => pages }
      await runner().run('acme')
      expect(model.calls).toHaveLength(2)

      await runner().run('acme')
      expect(model.calls).toHaveLength(2) // same pages: nothing to do

      pages = ['auth', 'auth/login']
      const r = await runner().run('acme')
      expect(model.calls).toHaveLength(3)
      expect(r.goals.find((g) => g.goalId === 'goal://stream/a')?.outcome).toBe('written')
      expect(r.goals.find((g) => g.goalId === 'goal://stream/b')?.outcome).toBe('current')
    })

    it('puts the changed pages in the fact sheet, so the model may cite them', async () => {
      nodes = [merged(1, 'a'), leaf(2, 'a'), leaf(3, 'b')]
      concepts = { changedPages: async () => ['auth/login'] }
      model.reply = () =>
        JSON.stringify({ ...good, drift: { level: 'possible', text: 'Work moved.', evidence: ['auth/login'] } })
      await runner().run('acme')
      expect(model.calls[0]!.prompt).toContain('auth/login')
      expect(await records()).toHaveLength(1) // goal a cites a page it was given; goal b was not given it
    })
  })
})
