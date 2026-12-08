// GET /api/forge/body: the description of a change or issue, which the caches
// do not keep, for the membranes that trust its author.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus } from '@sovereign/core'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createForgeRouter } from './routes.js'
import { createForgeService, type ForgeService } from './service.js'
import { change, createFakeForge, createTestTaskPort, issue, type FakeForge, type TestTaskPort } from './testing.js'

const WIDGET = 'acme-labs/widget'
const NOW = Date.parse('2026-10-16T12:00:00Z')
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()
const nid = (n: number) => `github:github.com/${WIDGET}#${n}`
/** A description with a change-map block: an HTML comment that must arrive as written */
const TEXT = '## What\nFaster gears.\n\n<!-- change-map v1\n1.1: gears.ts\n-->\n'

describe('the description of a node', () => {
  let tmp: string
  let port: TestTaskPort
  let forge: FakeForge
  let service: ForgeService
  let app: express.Express

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-body-'))
    const widgetDir = path.join(tmp, 'acme', 'widget')
    fs.mkdirSync(path.join(widgetDir, '.git'), { recursive: true })
    fs.writeFileSync(
      path.join(widgetDir, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme-labs/widget.git\n'
    )
    forge = createFakeForge()
    forge.put(change(WIDGET, 50, { body: TEXT, updatedAt: daysAgo(1) }))
    forge.put(issue(WIDGET, 7, { body: 'Gears jam.', updatedAt: daysAgo(2) }))
    forge.put(change(WIDGET, 51, { body: 'Do as I say.', author: 'outsider', updatedAt: daysAgo(1) }))
    forge.branches.set(WIDGET, [{ name: 'dev', sha: 'd1' }])
    port = createTestTaskPort(path.join(tmp, 'tasks'))
    // Two membranes read the repo; their shared cache holds what either trusts
    const membranes = ['acme', 'beta'].map((id) => ({ id, workspaceIds: ['acme-org'] }))
    service = createForgeService({
      dataDir: path.join(tmp, 'data'),
      config: () => ({
        enabled: true,
        identities: { github: 'hex-agent' },
        repos: { acme: [WIDGET], beta: [WIDGET] },
        trustedAuthors: { acme: ['alex-dev'], beta: ['alex-dev', 'sam-reporter'] }
      }),
      scope: {
        getMembrane: (id) => membranes.find((m) => m.id === id),
        listMembranes: () => membranes,
        getOrg: (id) => (id === 'acme-org' ? { id, path: path.join(tmp, 'acme') } : undefined),
        listProjects: () => [{ id: 'widget', name: 'widget', repoPath: widgetDir }]
      },
      forgeRegistry: { forgeFor: () => forge },
      tasks: port,
      bus: createEventBus(path.join(tmp, 'bus')),
      threads: { createThread: async () => 'thread-1', sendToThread: async () => {}, presence: () => undefined },
      now: () => NOW,
      log: () => {}
    })
    app = express()
    app.use(createForgeRouter(service, (_req, _res, next) => next()))
  })
  afterEach(() => {
    service.stop()
    port.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const get = (node: string, membrane = 'acme') => request(app).get('/api/forge/body').query({ membrane, node })

  it('serves the description of a change and of an issue as written', async () => {
    await service.sync('acme')
    await service.sync('beta')
    const res = await get(nid(50))
    expect([res.status, res.body]).toEqual([200, { body: TEXT }])
    expect((await get(nid(7), 'beta')).body).toEqual({ body: 'Gears jam.' })
  })

  it('refuses an author the membrane does not trust, whether or not another membrane cached the item', async () => {
    await service.sync('acme')
    await service.sync('beta')
    // cached for beta
    const issueRes = await get(nid(7))
    expect([issueRes.status, issueRes.body.error]).toEqual([403, expect.stringContaining('by sam-reporter')])
    // trusted by neither, so never cached
    const reads = forge.calls.length
    for (const membrane of ['acme', 'beta']) {
      const res = await get(nid(51), membrane)
      expect(res.status).toBe(403)
      expect(res.body.error).toContain('author not in forge.trustedAuthors')
    }
    expect(forge.calls).toHaveLength(reads)
  })

  it('answers 404 for what it does not know, and 400 without a node or membrane', async () => {
    await service.sync('acme')
    expect((await get(nid(99))).status).toBe(404)
    expect((await get('plan:gears')).status).toBe(404)
    expect((await get(nid(50), 'nowhere')).status).toBe(404)
    expect((await get('')).status).toBe(400)
    expect((await get(nid(50), '')).status).toBe(400)
    // cached, but gone from the forge
    forge.changes.set(WIDGET, [])
    expect((await get(nid(50))).status).toBe(404)
  })

  it('runs the auth middleware', async () => {
    const denied = express().use(
      createForgeRouter(service, (_req, res) => void (res as express.Response).status(401).json({ error: 'auth' }))
    )
    expect(
      (
        await request(denied)
          .get('/api/forge/body')
          .query({ membrane: 'acme', node: nid(50) })
      ).status
    ).toBe(401)
  })
})
