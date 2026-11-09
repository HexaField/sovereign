import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import request from 'supertest'
import { createEventBus } from '@sovereign/core'
import { createContextMetricsWorker } from '@sovereign/context-metrics'
import { createSystemModule, type SystemModule } from './system.js'
import { createSystemRoutes, type SystemRouter } from './routes.js'

const iso = (ms: number) => new Date(ms).toISOString()
const now = Date.now()
let root: string
let dataDir: string
let projectsDir: string
let system: SystemModule
const routers: SystemRouter[] = []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sys-ctx-'))
  dataDir = path.join(root, 'data')
  projectsDir = path.join(root, 'projects')
  fs.mkdirSync(path.join(dataDir, 'agent-backend', 'claude-code-state'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true })
  fs.mkdirSync(path.join(projectsDir, '-p'), { recursive: true })
  fs.writeFileSync(
    path.join(dataDir, 'agent-backend', 'claude-code-state', 'thread-1.json'),
    JSON.stringify({ version: 1, data: { backendSessionId: 'sess-1', label: 'Chat', contextWindow: 200_000 } })
  )
  fs.writeFileSync(
    path.join(dataDir, 'threads.json'),
    JSON.stringify({ version: 2, threads: [{ id: 'thread-1', label: 'Chat', membraneId: 'mem' }] })
  )
  fs.writeFileSync(
    path.join(projectsDir, '-p', 'sess-1.jsonl'),
    JSON.stringify({
      timestamp: iso(now - 1000),
      message: {
        id: 'm1',
        role: 'assistant',
        content: [{ type: 'text', text: 'x' }],
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: 165_000,
          cache_creation_input_tokens: 10_000,
          output_tokens: 50
        }
      }
    })
  )
  system = createSystemModule(createEventBus(dataDir), dataDir)
})

afterEach(async () => {
  for (const r of routers.splice(0)) await r.dispose()
  system.dispose()
  fs.rmSync(root, { recursive: true, force: true })
})

const app = () => {
  const a = express()
  a.use(express.json())
  const r = createSystemRoutes({
    system,
    dataDir,
    agentDir: projectsDir.replace(/\/projects$/, ''),
    contextMetrics: { projectsDir }
  } as any)
  routers.push(r)
  a.use(r)
  return a
}

describe('GET /api/system/context', () => {
  it('serves the Context-tab report sections', async () => {
    const res = await request(app()).get('/api/system/context?days=1')
    expect(res.status).toBe(200)
    for (const k of [
      'headline',
      'cache',
      'kinds',
      'threadsNow',
      'overTime',
      'tokensByKind',
      'tokensByMembrane',
      'topSessions',
      'seenTools',
      'bashHeads',
      'toolCalls',
      'optimisations',
      'subagentsByHarness',
      'alerts'
    ])
      expect(res.body).toHaveProperty(k)
    expect(res.body.cache.reads).toBe(165_000)
    expect(res.body.headline.callsToday).toBe(1)
    expect(res.body.threadsNow[0].threadId).toBe('thread-1')
    expect(res.body.threadsNow[0].contextTokens).toBe(175_000)
    const hot = res.body.alerts.find((a: any) => a.kind === 'hot-thread')
    expect(hot.count).toBe(1)
    expect(hot.items[0].threadId).toBe('thread-1')
  })

  it('defaults to the 7-day window and accepts days=7', async () => {
    const res = await request(app()).get('/api/system/context')
    expect(res.status).toBe(200)
    expect(res.body.window.days).toBe(7)
  })

  it('runs the report on a worker: concurrent same-window requests share one collect', async () => {
    const countFile = path.join(root, 'collect-count.txt')
    const entry = path.join(root, 'count-worker.mjs')
    fs.writeFileSync(
      entry,
      `import { parentPort, workerData } from 'node:worker_threads'\n` +
        `import fs from 'node:fs'\n` +
        `parentPort.on('message', (msg) => {\n` +
        `  fs.appendFileSync(workerData.countFile, 'x')\n` +
        `  setTimeout(() => parentPort.postMessage({ id: msg.id, report: { window: { days: msg.days } } }), 20)\n` +
        `})\n`
    )
    const worker = createContextMetricsWorker({ dataDir, projectsDir }, { entry, workerData: { countFile } })
    const a = express()
    a.use(express.json())
    const r = createSystemRoutes({ system, dataDir, contextMetrics: { projectsDir, worker } } as any)
    routers.push(r)
    a.use(r)

    const [one, two] = await Promise.all([
      request(a).get('/api/system/context?days=1'),
      request(a).get('/api/system/context?days=1')
    ])
    expect(one.status).toBe(200)
    expect(two.status).toBe(200)
    // Two requests, one collect.
    expect(fs.readFileSync(countFile, 'utf8')).toBe('x')
  })

  it('answers 500 on a worker error and spawns a fresh worker for the next request', async () => {
    const marker = path.join(root, 'failed-once')
    const entry = path.join(root, 'flaky-worker.mjs')
    fs.writeFileSync(
      entry,
      `import { parentPort, workerData } from 'node:worker_threads'\n` +
        `import fs from 'node:fs'\n` +
        `parentPort.on('message', (msg) => {\n` +
        `  if (!fs.existsSync(workerData.marker)) { fs.writeFileSync(workerData.marker, '1'); process.exit(1) }\n` +
        `  parentPort.postMessage({ id: msg.id, report: { ok: true } })\n` +
        `})\n`
    )
    const worker = createContextMetricsWorker({ dataDir, projectsDir }, { entry, workerData: { marker } })
    const a = express()
    a.use(express.json())
    const r = createSystemRoutes({ system, dataDir, contextMetrics: { projectsDir, worker } } as any)
    routers.push(r)
    a.use(r)

    const failed = await request(a).get('/api/system/context')
    expect(failed.status).toBe(500)
    const next = await request(a).get('/api/system/context')
    expect(next.status).toBe(200)
    expect(next.body.ok).toBe(true)
  })
})

describe('POST /api/system/context/reclaimable', () => {
  it('rejects a missing session', async () => {
    const res = await request(app()).post('/api/system/context/reclaimable').send({})
    expect(res.status).toBe(400)
  })

  it('runs the cozempic dry run and reports per-strategy savings', async () => {
    const bin = path.join(root, 'fake-cozempic')
    fs.writeFileSync(
      bin,
      '#!/bin/sh\necho "Before 61.0K tokens 11.63MB 3,803 messages"\necho "After 31.8K tokens 1.33MB 220 messages"\necho "Saved 29.3K tokens (47.9%) 10.30MB freed"\necho ""\necho "What changed:"\necho "  compact-summary-collapse 10.20MB 3583 msgs"\necho "  tool-use-result-strip 77.4KB 18 msgs"\n'
    )
    fs.chmodSync(bin, 0o755)
    const a = express()
    a.use(express.json())
    const r = createSystemRoutes({
      system,
      dataDir,
      contextMetrics: { projectsDir, cozempicBin: bin }
    } as any)
    routers.push(r)
    a.use(r)
    const res = await request(a).post('/api/system/context/reclaimable').send({ session: 'sess-1' })
    expect(res.status).toBe(200)
    expect(res.body.savedPct).toBeGreaterThan(85)
    expect(res.body.strategies[0]).toEqual({
      name: 'compact-summary-collapse',
      charsSaved: 10_695_475,
      messagesAffected: 3583
    })
  })
})
