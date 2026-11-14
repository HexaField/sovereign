import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { WebSocketServer, WebSocket } from 'ws'
import { checkRequest, createRequestGuard, createWsOriginVerifier } from './request-guard.js'

let allowed: string[] = []
const opts = { allowedOrigins: () => allowed, localHostnames: () => ['hub'] }

let server: http.Server
let wss: WebSocketServer
let port: number

beforeAll(async () => {
  const app = express()
  app.use(createRequestGuard(opts))
  app.get('/api/ping', (_req, res) => {
    res.json({ ok: true })
  })
  app.post('/api/ping', (_req, res) => {
    res.json({ ok: true })
  })
  app.get('/', (_req, res) => {
    res.send('<html></html>')
  })
  app.get(/^\/api\/files\/view(\/.+)$/, (_req, res) => {
    res.send('file')
  })
  server = http.createServer(app)
  wss = new WebSocketServer({ server, path: '/ws', verifyClient: createWsOriginVerifier(opts) })
  wss.on('connection', (ws) => ws.send('hello'))
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  wss.close()
  await new Promise<void>((r) => server.close(() => r()))
})

function call(
  method: string,
  path: string,
  headers: Record<string, string>
): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }))
    })
    req.on('error', reject)
    req.end()
  })
}

function openWs(headers: Record<string, string>): Promise<'open' | number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers })
    ws.on('message', () => {
      ws.close()
      resolve('open')
    })
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
    ws.on('error', () => resolve(0))
  })
}

describe('request guard over HTTP', () => {
  it('refuses a cross-site Origin on reads and writes', async () => {
    expect((await call('GET', '/api/ping', { origin: 'https://evil.example' })).status).toBe(403)
    expect((await call('POST', '/api/ping', { origin: 'https://evil.example' })).status).toBe(403)
    expect((await call('OPTIONS', '/api/ping', { origin: 'https://evil.example' })).status).toBe(403)
    expect((await call('POST', '/api/ping', { origin: 'null' })).status).toBe(403)
  })

  it('refuses Sec-Fetch-Site: cross-site, also without an Origin', async () => {
    expect((await call('GET', '/api/ping', { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect(
      (await call('GET', '/api/ping', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' })).status
    ).toBe(403)
  })

  it('allows requests with no Origin (curl, voice nodes, MCP, the server itself)', async () => {
    expect((await call('GET', '/api/ping', {})).status).toBe(200)
    expect((await call('POST', '/api/ping', { 'sec-fetch-mode': 'cors' })).status).toBe(200)
  })

  it('allows the same origin: Origin host equals Host, or the proxy X-Forwarded-Host', async () => {
    expect(
      (await call('POST', '/api/ping', { origin: `http://127.0.0.1:${port}`, 'sec-fetch-site': 'same-origin' })).status
    ).toBe(200)
    expect((await call('POST', '/api/ping', { host: 'localhost:5801', origin: 'http://localhost:5801' })).status).toBe(
      200
    )
    // tailscale serve: https on the tailnet name, proxied to plain http on loopback.
    expect(
      (
        await call('POST', '/api/ping', {
          host: 'hub.example-tailnet.ts.net:5801',
          origin: 'https://hub.example-tailnet.ts.net:5801'
        })
      ).status
    ).toBe(200)
    // Vite dev server: changeOrigin rewrites Host, xfwd keeps the browser's host.
    expect(
      (
        await call('POST', '/api/ping', {
          host: 'localhost:5801',
          'x-forwarded-host': 'localhost:3000',
          origin: 'https://localhost:3000'
        })
      ).status
    ).toBe(200)
    expect(
      (await call('POST', '/api/ping', { host: '192.0.2.10:5801', origin: 'http://192.0.2.10:5801' })).status
    ).toBe(200)
    expect((await call('GET', '/api/ping', { host: 'hub:5801', 'sec-fetch-site': 'same-origin' })).status).toBe(200)
  })

  it('refuses an Origin on another port of the same host', async () => {
    expect((await call('POST', '/api/ping', { host: 'localhost:5801', origin: 'http://localhost:8080' })).status).toBe(
      403
    )
  })

  it('refuses a public DNS name as Host from a browser (DNS rebinding)', async () => {
    expect(
      (await call('GET', '/api/ping', { host: 'rebind.evil.example:5801', 'sec-fetch-site': 'same-origin' })).status
    ).toBe(403)
    expect(
      (await call('POST', '/api/ping', { host: 'rebind.evil.example:5801', origin: 'http://rebind.evil.example:5801' }))
        .status
    ).toBe(403)
    // A rebound page is same-origin, so it may add any non-forbidden header without a preflight.
    expect(
      (
        await call('POST', '/api/ping', {
          host: 'rebind.evil.example:5801',
          'x-forwarded-host': 'localhost:5801',
          origin: 'http://rebind.evil.example:5801'
        })
      ).status
    ).toBe(403)
    // Not a browser: no Origin, no Sec-Fetch-Site. The Host is not checked.
    expect((await call('GET', '/api/ping', { host: 'sovereign.example.org' })).status).toBe(200)
  })

  it('allows an origin from server.allowedOrigins, read on each request', async () => {
    const headers = { host: 'localhost:5801', origin: 'https://app.example.org' }
    expect((await call('POST', '/api/ping', headers)).status).toBe(403)
    allowed = ['https://app.example.org/']
    try {
      expect((await call('POST', '/api/ping', headers)).status).toBe(200)
      // Its host also counts as local for the rebinding check.
      expect(
        (await call('GET', '/api/ping', { host: 'app.example.org', 'sec-fetch-site': 'same-origin' })).status
      ).toBe(200)
    } finally {
      allowed = []
    }
  })

  it('sends no CORS headers', async () => {
    const res = await call('GET', '/api/ping', { origin: `http://127.0.0.1:${port}` })
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('lets a cross-site link open the app shell, not the API', async () => {
    const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
    expect((await call('GET', '/', nav)).status).toBe(200)
    expect((await call('GET', '/api/ping', nav)).status).toBe(403)
    expect((await call('POST', '/', nav)).status).toBe(403)
    expect((await call('GET', '/', { ...nav, 'sec-fetch-dest': 'iframe' })).status).toBe(403)
  })

  it('lets a sandboxed file view load the files beside it (no-cors GET, no CORS headers)', async () => {
    const own = `http://127.0.0.1:${port}/api/files/view/home/u/plan/index.html`
    const res = await call('GET', '/api/files/view/home/u/plan/style.css', {
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'no-cors',
      referer: own
    })
    expect(res.status).toBe(200)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
    const fromSandbox = { origin: 'null', 'sec-fetch-site': 'cross-site', referer: own }
    expect((await call('GET', '/api/files/view/home/u/x.json', fromSandbox)).status).toBe(200)
    expect((await call('GET', '/api/files/view/home/u/x.json', { origin: 'https://evil.example' })).status).toBe(403)
    expect(
      (await call('POST', '/api/files/view/home/u/x.json', { 'sec-fetch-site': 'cross-site', referer: own })).status
    ).toBe(403)
  })

  it('refuses a file view that another site embeds (<script src>, <img>), with its own Referer or none', async () => {
    const embed = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' }
    expect((await call('GET', '/api/files/view/home/u/.ssh/id_ed25519', embed)).status).toBe(403)
    expect(
      (await call('GET', '/api/files/view/home/u/a.js', { ...embed, referer: 'https://evil.example/page' })).status
    ).toBe(403)
  })
})

describe('request guard over WebSocket', () => {
  it('refuses a cross-site Origin on upgrade', async () => {
    expect(await openWs({ origin: 'https://evil.example' })).toBe(403)
  })

  it('accepts the same origin and no Origin', async () => {
    expect(await openWs({ origin: `http://127.0.0.1:${port}` })).toBe('open')
    expect(await openWs({})).toBe('open')
  })
})

describe('checkRequest', () => {
  const req = (headers: Record<string, string>, method = 'GET', url = '/api/x') => ({ method, url, headers })
  it('names the reason for a refusal', () => {
    expect(checkRequest(req({ host: 'localhost', origin: 'https://evil.example' }), opts)).toEqual({
      ok: false,
      reason: 'origin https://evil.example is not allowed'
    })
    expect(checkRequest(req({ host: 'localhost', 'sec-fetch-site': 'cross-site' }), opts)).toEqual({
      ok: false,
      reason: 'cross-site request'
    })
  })

  it('treats default ports as equal (https://h and h:443)', () => {
    expect(
      checkRequest(req({ host: 'hub.example-tailnet.ts.net:443', origin: 'https://hub.example-tailnet.ts.net' }), opts)
        .ok
    ).toBe(true)
    expect(checkRequest(req({ host: '[::1]:5801', origin: 'http://[::1]:5801' }), opts).ok).toBe(true)
  })
})
