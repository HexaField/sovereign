// Planning data through the service and its routes: place records (milestone, concept, label) with user >
// rethink per field, the milestones and concept trees GET /api/forge serves, stored canvas positions, and
// the loop refusal on prerequisites.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus, type BusEvent, type ForgeGraph, type WorkNode } from '@sovereign/core'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createForgeRouter } from './routes.js'
import { createForgeService, type ForgeService } from './service.js'
import { change, createFakeForge, createTestTaskPort, issue, type TestTaskPort } from './testing.js'
import type { ForgeConfig } from './types.js'

const WIDGET = 'acme-labs/widget'
const NOW = Date.parse('2026-10-16T12:00:00Z')
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()
const nid = (n: number) => `github:github.com/${WIDGET}#${n}`
const MS = [
  { id: 'closed', name: 'Closed beta', note: 'testers' },
  { id: 'open', name: 'Open beta' },
  { id: 'launch', name: 'Launch' }
]
const PAGE = { repo: WIDGET, page: 'gears/teeth.md' }

describe('forge planning data', () => {
  let tmp: string
  let port: TestTaskPort
  let service: ForgeService
  let app: express.Express
  let events: BusEvent[]
  let forgeCfg: Partial<ForgeConfig>

  function make() {
    const forge = createFakeForge()
    forge.put(change(WIDGET, 50, { title: 'fix: teeth slip', updatedAt: daysAgo(1) }))
    forge.put(change(WIDGET, 51, { title: 'Faster gears', updatedAt: daysAgo(1) }))
    forge.put(issue(WIDGET, 7, { title: 'Gears jam', updatedAt: daysAgo(2) }))
    forge.branches.set(WIDGET, [{ name: 'dev', sha: 'd1' }])
    port = createTestTaskPort(path.join(tmp, 'tasks'))
    const widgetDir = path.join(tmp, 'acme', 'widget')
    const membranes = [
      { id: 'acme', workspaceIds: ['acme-org'] },
      { id: 'plain', workspaceIds: ['acme-org'] }
    ]
    const bus = createEventBus(path.join(tmp, 'bus'))
    bus.on('forge.updated', (e) => void events.push(e))
    service = createForgeService({
      dataDir: path.join(tmp, 'data'),
      config: () => forgeCfg,
      scope: {
        getMembrane: (id) => membranes.find((m) => m.id === id),
        listMembranes: () => membranes,
        getOrg: (id) => (id === 'acme-org' ? { id, path: path.join(tmp, 'acme') } : undefined),
        listProjects: () => [{ id: 'widget', name: 'widget', repoPath: widgetDir }]
      },
      forgeRegistry: { forgeFor: () => forge },
      tasks: port,
      bus,
      threads: { createThread: async () => 'thread-1', sendToThread: async () => {}, presence: () => undefined },
      now: () => NOW,
      log: () => {}
    })
    app = express()
    app.use(createForgeRouter(service, (_req, _res, next) => next()))
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-place-'))
    events = []
    forgeCfg = {
      enabled: true,
      identities: { github: 'hex-agent' },
      repos: { acme: [WIDGET], plain: [WIDGET] },
      milestones: { acme: MS },
      mentalModels: { acme: [{ repo: WIDGET, path: 'mental-models', ref: 'main' }] }
    }
    const widgetDir = path.join(tmp, 'acme', 'widget')
    fs.mkdirSync(path.join(widgetDir, 'mental-models', 'gears'), { recursive: true })
    const git = (...a: string[]) => execFileSync('git', ['-C', widgetDir, ...a], { stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    git('remote', 'add', 'origin', 'git@github.com:acme-labs/widget.git')
    fs.writeFileSync(
      path.join(widgetDir, 'mental-models', 'README.md'),
      '# Widget models\n\n## Index\n\n- [Gears](gears.md)\n  - [Teeth](gears/teeth.md)\n'
    )
    fs.writeFileSync(path.join(widgetDir, 'mental-models', 'gears.md'), '# Gears\n')
    fs.writeFileSync(path.join(widgetDir, 'mental-models', 'gears', 'teeth.md'), '# Teeth and pitch\n')
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.org', 'commit', '-q', '-m', 'models')
    make()
  })
  afterEach(() => {
    service.stop()
    port.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const q = (membrane = 'acme') => `membrane=${membrane}`
  const place = (id: string, body: object, membrane = 'acme') =>
    request(app)
      .put(`/api/forge/nodes/${encodeURIComponent(id)}/place?${q(membrane)}`)
      .send(body)
  const graph = async (membrane = 'acme'): Promise<ForgeGraph> =>
    (await request(app).get(`/api/forge?${q(membrane)}`)).body
  const nodeOf = async (n: number, membrane = 'acme'): Promise<WorkNode> =>
    (await graph(membrane)).nodes.find((x) => x.id === nid(n))!

  describe('GET /api/forge', () => {
    it('serves the milestones in config order, the concept tree at the resolved commit, and no positions yet', async () => {
      await service.sync('acme')
      const g = await graph()
      expect(g.milestones).toEqual(MS)
      expect(g.positions).toEqual([])
      expect(g.concepts).toHaveLength(1)
      expect(g.concepts![0]).toMatchObject({ repo: WIDGET, ref: expect.stringMatching(/^[0-9a-f]{40}$/) })
      expect(g.concepts![0].pages).toEqual([
        { id: 'README.md', title: 'Widget models', parent: null },
        { id: 'gears.md', title: 'Gears', parent: 'README.md' },
        { id: 'gears/teeth.md', title: 'Teeth and pitch', parent: 'gears.md' }
      ])
    })

    it('a membrane with no milestones and no mental models: empty lists, no node milestone', async () => {
      await service.sync('plain')
      const g = await graph('plain')
      expect(g.milestones).toEqual([])
      expect(g.concepts).toEqual([])
      expect(g.nodes.every((n) => n.milestone === undefined)).toBe(true)
    })

    it('resolves each node: untagged by default, its stream tag, its own tag', async () => {
      await service.sync('acme')
      expect((await nodeOf(50)).milestone).toBeUndefined()
      const goal = await service.createStream('acme', 'Gears')
      await service.addMember(goal.id, nid(50), 'acme')
      await service.addMember(goal.id, nid(51), 'acme')
      expect((await place(goal.id, { milestone: 'open' })).status).toBe(200)
      expect((await nodeOf(50)).milestone).toEqual({ id: 'open', source: 'stream', from: goal.id })
      await place(nid(51), { milestone: 'closed' })
      expect((await nodeOf(51)).milestone).toEqual({ id: 'closed', source: 'own' })
    })

    it('a prerequisite or a base branch takes no milestone from the items that need it', async () => {
      await service.sync('acme')
      await place(nid(51), { milestone: 'closed' })
      await request(app)
        .post(`/api/forge/edges?${q()}`)
        .send({ kind: 'depends-on', from: nid(51), to: nid(50) })
        .expect(200)
      const g = await graph()
      expect(g.nodes.find((n) => n.id === nid(50))!.milestone).toBeUndefined()
      const dev = g.nodes.find((n) => n.kind === 'branch' && n.title === 'dev')!
      expect(dev.milestone).toBeUndefined()
    })
  })

  describe('PUT /api/forge/nodes/:id/place', () => {
    it('sets the user place: absent stays, null clears, the answer is the updated node', async () => {
      await service.sync('acme')
      const res = await place(nid(50), {
        milestone: 'open',
        concept: PAGE,
        label: '  Teeth slip  ',
        reason: 'about teeth'
      })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({
        id: nid(50),
        concept: PAGE,
        label: 'Teeth slip',
        placeSource: 'user',
        milestone: { id: 'open', source: 'own' }
      })
      // Only the label changes.
      expect((await place(nid(50), { label: 'Slipping teeth' })).body).toMatchObject({
        concept: PAGE,
        label: 'Slipping teeth',
        milestone: { id: 'open', source: 'own' }
      })
      // null clears one field each.
      const cleared = (await place(nid(50), { concept: null, milestone: null })).body as WorkNode
      expect(cleared.concept).toBeUndefined()
      expect(cleared.label).toBe('Slipping teeth')
      expect(cleared.milestone).toBeUndefined()
      expect((await place(nid(50), { label: null })).body.placeSource).toBeUndefined()
      expect(await port.listPlaces('acme')).toEqual([])
    })

    it('takes {none: true} as a concept, and emits forge.updated', async () => {
      await service.sync('acme')
      events = []
      const res = await place(nid(51), { concept: { none: true }, reason: 'no page fits' })
      expect(res.body.concept).toEqual({ none: true })
      expect(events.map((e) => e.type)).toContain('forge.updated')
      expect(await port.listPlaces('acme')).toMatchObject([{ nodeId: nid(51), source: 'user', reason: 'no page fits' }])
    })

    it('refuses what it cannot place: unknown milestone, concept page, bad label, no field, unknown id', async () => {
      await service.sync('acme')
      const status = async (body: object, id = nid(50), membrane = 'acme') => (await place(id, body, membrane)).status
      expect(await status({ milestone: 'nope' })).toBe(400)
      expect(await status({ concept: { repo: WIDGET, page: 'missing.md' } })).toBe(400)
      expect(await status({ concept: { repo: 'other/repo', page: 'gears.md' } })).toBe(400)
      expect(await status({ concept: 'gears.md' })).toBe(400)
      expect(await status({ label: '   ' })).toBe(400)
      expect(await status({ label: 'x'.repeat(81) })).toBe(400)
      expect(await status({ label: 5 })).toBe(400)
      expect(await status({})).toBe(400)
      expect(await status({ reason: 'only a reason' })).toBe(400)
      expect(await status({ label: 'x'.repeat(80) })).toBe(200)
      expect(await status({ label: 'ok' }, nid(99))).toBe(404)
      expect(await status({ milestone: 'open' }, nid(50), 'plain')).toBe(400) // plain has no milestones
      expect(
        (
          await request(app)
            .put(`/api/forge/nodes/${encodeURIComponent(nid(50))}/place`)
            .send({ label: 'a' })
        ).status
      ).toBe(400)
    })

    it('sets a sprint on a node, refuses a day that is not a Monday, and clears it with null', async () => {
      await service.sync('acme')
      const res = await place(nid(50), { sprint: '2026-12-14' })
      expect(res.status).toBe(200)
      expect(res.body.sprint).toBe('2026-12-14')
      expect((await graph()).nodes.find((n) => n.id === nid(50))!.sprint).toBe('2026-12-14')
      for (const bad of ['2026-12-15', '2026-02-30', 'next week', 20261214])
        expect((await place(nid(50), { sprint: bad })).status).toBe(400)
      // The other fields stay; null clears the sprint, and with it the record.
      expect((await place(nid(50), { label: 'Teeth' })).body).toMatchObject({ label: 'Teeth', sprint: '2026-12-14' })
      expect((await place(nid(50), { sprint: null, label: null })).body.sprint).toBeUndefined()
      expect(await port.listPlaces('acme')).toEqual([])
    })

    it('a stream takes a milestone only, and it shows as WorkStream.milestone', async () => {
      const goal = await service.createStream('acme', 'Gears')
      const res = await place(goal.id, { milestone: 'open' })
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ id: goal.id, name: 'Gears', milestone: 'open' })
      expect((await graph()).workstreams.find((w) => w.id === goal.id)!.milestone).toBe('open')
      expect((await place(goal.id, { label: 'x' })).status).toBe(400)
      expect((await place(goal.id, { concept: { none: true } })).status).toBe(400)
      expect((await place(goal.id, { sprint: '2026-12-14' })).status).toBe(400)
      expect((await place(goal.id, { milestone: null })).body.milestone).toBeUndefined()
      expect((await graph()).workstreams.find((w) => w.id === goal.id)!.milestone).toBeUndefined()
    })
  })

  describe('rethink places', () => {
    it('fills fields the user left, never writes over a user field (409), and cannot clear', async () => {
      await service.sync('acme')
      expect(
        await service.setPlace('acme', nid(51), { label: 'Quicker gears', milestone: 'open' }, 'rethink', 'faster')
      ).toMatchObject({ label: 'Quicker gears', placeSource: 'rethink', milestone: { id: 'open', source: 'own' } })
      await place(nid(51), { label: 'Faster gears (mine)' })
      await expect(service.setPlace('acme', nid(51), { label: 'Another' }, 'rethink')).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("user's choice")
      })
      // A field the user did not set is still rethink's to write.
      expect(await service.setPlace('acme', nid(51), { concept: PAGE }, 'rethink')).toMatchObject({
        concept: PAGE,
        label: 'Faster gears (mine)',
        placeSource: 'user'
      })
      await expect(service.setPlace('acme', nid(51), { concept: null }, 'rethink')).rejects.toMatchObject({
        status: 400
      })
      // The user clearing a field brings rethink's back.
      expect((await place(nid(51), { label: null })).body).toMatchObject({
        label: 'Quicker gears',
        placeSource: 'rethink'
      })
    })

    it('rethink tags a stream, unless the user did', async () => {
      const goal = await service.createStream('acme', 'Gears')
      expect(await service.setPlace('acme', goal.id, { milestone: 'open' }, 'rethink')).toMatchObject({
        milestone: 'open'
      })
      await place(goal.id, { milestone: 'launch' })
      await expect(service.setPlace('acme', goal.id, { milestone: 'closed' }, 'rethink')).rejects.toMatchObject({
        status: 409
      })
    })
  })

  describe('canvas positions', () => {
    const putPositions = (positions: unknown, membrane = 'acme') =>
      request(app)
        .put(`/api/forge/positions?${q(membrane)}`)
        .send({ positions })
    const p = (id: string, region: string, x: number, y: number) => ({ id, region, x, y })

    it('upserts by id, serves them with the graph, and emits forge.updated', async () => {
      events = []
      const res = await putPositions([p(nid(50), 'closed', 10, 20), p(`tree:open:s1`, 'open', 5, 6)])
      expect(res.status).toBe(200)
      expect(res.body.positions).toHaveLength(2)
      expect(events.map((e) => e.type)).toContain('forge.updated')
      const again = await putPositions([p(nid(50), 'launch', -30.5, 0)])
      expect(again.body.positions).toEqual([p(nid(50), 'launch', -30.5, 0), p('tree:open:s1', 'open', 5, 6)])
      expect((await graph()).positions).toEqual(again.body.positions)
    })

    it('refuses an unknown region, a bad id, a non-finite coordinate, a non-list, and writes none of a bad batch', async () => {
      for (const bad of [
        [p(nid(50), 'nowhere', 1, 1)],
        [{ id: '', region: 'closed', x: 1, y: 1 }],
        [{ id: 5, region: 'closed', x: 1, y: 1 }],
        [{ id: nid(50), region: 'closed', x: '1', y: 1 }],
        [{ id: nid(50), region: 'closed', x: Number.POSITIVE_INFINITY, y: 1 }],
        [{ id: nid(50), region: 'closed', x: 1, y: null }],
        'nope',
        [null]
      ])
        expect((await putPositions(bad)).status).toBe(400)
      expect((await putPositions([p(nid(51), 'closed', 1, 1), p(nid(50), 'nowhere', 1, 1)])).status).toBe(400)
      expect((await graph()).positions).toEqual([])
    })

    it('takes "unscheduled" as a region when the membrane has milestones', async () => {
      expect((await putPositions([p(nid(50), 'unscheduled', 1, 2)])).status).toBe(200)
      expect((await putPositions([p(nid(50), 'unscheduled', 1, 2)], 'plain')).status).toBe(400)
    })

    it('a milestone change of a node (user or rethink) drops its stored place, and only its own', async () => {
      await service.sync('acme')
      await putPositions([
        p(nid(50), 'unscheduled', 1, 2),
        p(nid(51), 'closed', 3, 4),
        p('tree:closed:g', 'closed', 5, 6)
      ])
      await place(nid(50), { label: 'Teeth' })
      expect((await graph()).positions!.map((x) => x.id)).toContain(nid(50))
      events = []
      await place(nid(50), { milestone: 'open' })
      expect(events.map((e) => e.type)).toContain('forge.updated')
      expect((await graph()).positions!.map((x) => x.id)).toEqual([nid(51), 'tree:closed:g'])
      await service.setPlace('acme', nid(51), { milestone: 'launch' }, 'rethink')
      expect((await graph()).positions!.map((x) => x.id)).toEqual(['tree:closed:g'])
      await putPositions([p(nid(50), 'open', 1, 2)])
      // The same milestone again is no change: the place stays.
      await place(nid(50), { milestone: 'open' })
      expect((await graph()).positions!.map((x) => x.id)).toContain(nid(50))
      await place(nid(50), { milestone: null })
      expect((await graph()).positions!.map((x) => x.id)).toEqual(['tree:closed:g'])
    })

    it('a membrane with no milestones has one region, "open"', async () => {
      expect((await putPositions([p(nid(50), 'open', 1, 2)], 'plain')).status).toBe(200)
      expect((await putPositions([p(nid(50), 'closed', 1, 2)], 'plain')).status).toBe(400)
      expect((await graph('plain')).positions).toEqual([p(nid(50), 'open', 1, 2)])
    })

    it('DELETE clears the given ids, or all with none, per membrane', async () => {
      await putPositions([p('a', 'closed', 1, 1), p('b', 'closed', 2, 2), p('c', 'open', 3, 3)])
      await putPositions([p('a', 'open', 1, 1)], 'plain')
      const del = (body?: object, membrane = 'acme') =>
        request(app)
          .delete(`/api/forge/positions?${q(membrane)}`)
          .send(body)
      expect((await del({ ids: ['a', 'zzz'] })).body.positions.map((x: { id: string }) => x.id)).toEqual(['b', 'c'])
      expect((await del({ ids: 'a' })).status).toBe(400)
      expect((await del()).body.positions).toEqual([])
      expect((await graph('plain')).positions).toHaveLength(1)
    })

    it('keeps positions across a restart', async () => {
      await putPositions([p(nid(50), 'closed', 7, 8)])
      service.stop()
      port.dispose()
      make()
      expect((await graph()).positions).toEqual([p(nid(50), 'closed', 7, 8)])
    })
  })

  describe('prerequisite loops', () => {
    it('POST /api/forge/edges refuses a depends-on that would close a loop with 409', async () => {
      await service.sync('acme')
      const dep = (from: number, to: number) =>
        request(app)
          .post(`/api/forge/edges?${q()}`)
          .send({ kind: 'depends-on', from: nid(from), to: nid(to) })
      expect((await dep(50, 51)).status).toBe(200)
      expect((await dep(51, 7)).status).toBe(200)
      const loop = await dep(7, 50)
      expect(loop.status).toBe(409)
      expect(loop.body.error).toMatch(/loop/)
      expect((await dep(51, 50)).status).toBe(409)
      expect((await dep(50, 7)).status).toBe(200) // not a loop: 50 → 7 follows 50 → 51 → 7
    })
  })
})
