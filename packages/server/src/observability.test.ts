import { afterEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { setTimeout as sleep } from 'node:timers/promises'
import { slowRequestLog, timestampConsole, watchEventLoop } from './observability.js'

afterEach(() => vi.restoreAllMocks())

describe('timestampConsole', () => {
  it('puts the ISO time first and keeps format strings working', () => {
    const log = vi.fn()
    const target = { log, info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    timestampConsole(target)
    target.log('%s items', 3)
    target.log({ a: 1 })
    expect(log.mock.calls[0][0]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z %s items$/)
    expect(log.mock.calls[0][1]).toBe(3)
    expect(log.mock.calls[1]).toEqual([expect.stringMatching(/Z$/), { a: 1 }])
  })
})

describe('slowRequestLog', () => {
  const app = express()
  app.use(slowRequestLog(30))
  const router = express.Router()
  router.get('/things/:id', async (req, res) => {
    await sleep(Number(req.query.ms ?? 0))
    res.send('12345')
  })
  router.get('/stream', async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    await sleep(60)
    res.end()
  })
  app.use('/api', router)

  it('logs a slow request by route pattern with status and bytes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await request(app).get('/api/things/42?ms=60')
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
    expect(warn.mock.calls[0][0]).toMatch(/^\[slow-request\] GET \/api\/things\/:id status=200 ms=\d+ bytes=5$/)
  })

  it('skips event streams, which stay open by design', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await request(app).get('/api/stream')
    await sleep(10)
    expect(warn).not.toHaveBeenCalled()
  })

  it('stays quiet for a fast request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await request(app).get('/api/things/42')
    await sleep(10)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('watchEventLoop', () => {
  it('logs a stall', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const stop = watchEventLoop(100, 300)
    try {
      await sleep(50)
      const until = Date.now() + 200
      while (Date.now() < until) {
        /* hold the loop */
      }
      await vi.waitFor(() => expect(warn).toHaveBeenCalled(), { timeout: 2000 })
      expect(warn.mock.calls[0][0]).toMatch(/^\[event-loop\] stalled max=\d+ms p99=\d+ms window=300ms$/)
    } finally {
      stop()
    }
  })
})
