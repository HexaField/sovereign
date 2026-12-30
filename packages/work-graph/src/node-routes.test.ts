// GET /api/forge/node (one node with its structure, what the IDE's review of a PR mounts) and
// ForgeService.changeOf / issueOf (a synced change or issue by repo slug and number, for any author).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus } from '@sovereign/core'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createForgeRouter } from './routes.js'
import { createForgeService, type ForgeService } from './service.js'
import { change, issue, createFakeForge, createTestTaskPort, type FakeForge, type TestTaskPort } from './testing.js'

const WIDGET = 'acme-labs/widget'
const NOW = Date.parse('2026-10-16T12:00:00Z')
const nid = (n: number) => `github:github.com/${WIDGET}#${n}`

describe('one node, and a change by repo and number', () => {
  let tmp: string
  let port: TestTaskPort
  let forge: FakeForge
  let service: ForgeService
  let app: express.Express

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-node-'))
    const widgetDir = path.join(tmp, 'acme', 'widget')
    fs.mkdirSync(path.join(widgetDir, '.git'), { recursive: true })
    fs.writeFileSync(
      path.join(widgetDir, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:acme-labs/widget.git\n'
    )
    forge = createFakeForge()
    forge.put(change(WIDGET, 50, { body: 'What', updatedAt: new Date(NOW).toISOString() }))
    forge.put(change(WIDGET, 51, { author: 'outsider', updatedAt: new Date(NOW).toISOString() }))
    forge.put(issue(WIDGET, 60, { author: 'alex-dev', updatedAt: new Date(NOW).toISOString() }))
    forge.branches.set(WIDGET, [{ name: 'dev', sha: 'd1' }])
    port = createTestTaskPort(path.join(tmp, 'tasks'))
    const membranes = [{ id: 'acme', workspaceIds: ['acme-org'] }]
    service = createForgeService({
      dataDir: path.join(tmp, 'data'),
      config: () => ({
        enabled: true,
        identities: { github: 'hex-agent' },
        repos: { acme: [WIDGET] },
        trustedAuthors: { acme: ['alex-dev'] }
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

  const get = (query: Record<string, string>) => request(app).get('/api/forge/node').query(query)

  it('serves a synced change as a node', async () => {
    await service.sync('acme')
    const res = await get({ membrane: 'acme', node: nid(50) })
    expect(res.status).toBe(200)
    expect(res.body.node.id).toBe(nid(50))
  })

  it('answers 404 for a node that is not there, and 400 without a node', async () => {
    await service.sync('acme')
    expect((await get({ membrane: 'acme', node: nid(999) })).status).toBe(404)
    expect((await get({ membrane: 'acme' })).status).toBe(400)
  })

  it('finds a synced change by repo (any case) and number', async () => {
    expect(service.changeOf(WIDGET, 50)).toBeUndefined()
    await service.sync('acme')
    expect(service.changeOf(WIDGET, 50)?.ref.id).toBe('50')
    expect(service.changeOf('ACME-labs/Widget', 50)?.author).toBe('alex-dev')
    // The cache keeps only trusted authors' changes, so an outsider's is not found
    expect(service.changeOf(WIDGET, 51)).toBeUndefined()
    expect(service.changeOf(WIDGET, 999)).toBeUndefined()
    expect(service.changeOf('acme-labs/other', 50)).toBeUndefined()
  })

  it('finds a synced issue by repo (any case) and number, and never a change as one', async () => {
    expect(service.issueOf(WIDGET, 60)).toBeUndefined()
    await service.sync('acme')
    expect(service.issueOf('ACME-labs/Widget', 60)?.ref).toMatchObject({ kind: 'issue', id: '60' })
    expect(service.issueOf(WIDGET, 50)).toBeUndefined()
    expect(service.changeOf(WIDGET, 60)).toBeUndefined()
  })
})
