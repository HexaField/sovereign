import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { request as httpRequest, type Server } from 'node:http'
import { startFrameClock } from './frame-clock.ts'
import { HtmlTile } from './tile-renderer.ts'
import { createTileServer, listen, MAX_BODY_BYTES } from './tile-server.ts'

describe('frame clock', () => {
  // Fake timers: on the real clock, a loaded machine decides the gaps, not the frame clock.
  it('fires a steady 15 fps from a source that never changes', () => {
    vi.useFakeTimers()
    try {
      const times: number[] = []
      const clock = startFrameClock({ fps: 15, now: () => Date.now(), onFrame: () => times.push(Date.now()) })
      vi.advanceTimersByTime(3000)
      const { frames, skipped } = clock.stop()
      expect(frames).toBe(46) // frames 0 to 45: the first at once, the last at 3000 ms
      expect(skipped).toBe(0)
      const gaps = times.slice(1).map((t, i) => t - times[i])
      expect(Math.max(...gaps)).toBeLessThanOrEqual(67)
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(66)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips to the current slot after a stall instead of bunching frames', async () => {
    let t = 0
    const seen: number[] = []
    const clock = startFrameClock({ fps: 10, now: () => t, onFrame: (n) => seen.push(n) })
    t = 1000 // a one-second stall: slots 1..9 are gone
    await new Promise((r) => setTimeout(r, 20))
    const { skipped } = clock.stop()
    expect(seen).toContain(10)
    expect(skipped).toBeGreaterThanOrEqual(9)
  })
})

describe('html tile', () => {
  let tile: HtmlTile
  let server: Server
  let base: string
  const call = (
    method: string,
    path: string,
    body?: string,
    headers: Record<string, string> = { 'content-type': 'text/html' }
  ) => fetch(`${base}${path}`, { method, body, headers })

  beforeAll(async () => {
    tile = await HtmlTile.launch()
    server = createTileServer(tile)
    base = `http://127.0.0.1:${await listen(server, 0)}`
  }, 60_000)
  afterAll(async () => {
    server?.close()
    await tile?.close()
  })

  it('paints at 640x360 and the held frame is a full I420 frame', () => {
    expect(tile.page.viewportSize()).toEqual({ width: 640, height: 360 })
    expect(tile.currentFrame()!.length).toBe((640 * 360 * 3) / 2)
  })

  it('GET /tile returns the body html', async () => {
    const res = await call('GET', '/tile')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('id="face"')
  })

  it('PUT /tile morphs the body, keeping elements that stay (same node, running animation)', async () => {
    await tile.page.evaluate(() => {
      ;(document.getElementById('face') as any).marker = 'kept'
    })
    const body = await (await call('GET', '/tile')).text()
    const res = await call(
      'PUT',
      '/tile',
      body.replace('<div id="card" class="card"></div>', '<div id="card" class="card on">hi</div>')
    )
    expect(res.status).toBe(204)
    expect(await tile.page.evaluate(() => (document.getElementById('face') as any).marker)).toBe('kept')
    expect(await tile.page.evaluate(() => document.getElementById('card')!.textContent)).toBe('hi')
  })

  it('PATCH /tile/:id morphs one element and its CSS transition runs', async () => {
    await new Promise((r) => setTimeout(r, 250)) // let the slide-in from the PUT get under way, so the reversal has a distance to travel
    await tile.page.evaluate(() => {
      ;(document.getElementById('card') as any).marker = 'same-node'
    })
    const res = await call('PATCH', '/tile/card', '<div id="card" class="card">bye</div>')
    expect(res.status).toBe(204)
    const state = await tile.page.evaluate(() => {
      const c = document.getElementById('card') as any
      return {
        marker: c.marker,
        text: c.textContent,
        running: c.getAnimations().some((a: any) => a.transitionProperty === 'transform')
      }
    })
    expect(state).toEqual({ marker: 'same-node', text: 'bye', running: true })
  })

  it('PATCH of an unknown id is 404; other bad requests are rejected', async () => {
    expect((await call('PATCH', '/tile/nope', '<div id="nope"></div>')).status).toBe(404)
    expect((await call('PATCH', '/tile/card', '')).status).toBe(400)
    expect((await call('PUT', '/tile', '<b>x</b>', { 'content-type': 'application/json' })).status).toBe(415)
    expect((await call('DELETE', '/tile')).status).toBe(405)
    expect((await call('GET', '/elsewhere')).status).toBe(404)
    const hostStatus = await new Promise<number>((resolve, reject) => {
      const port = new URL(base).port
      httpRequest({ host: '127.0.0.1', port, path: '/tile', headers: { host: 'evil.example' } }, (r) => {
        r.resume()
        resolve(r.statusCode!)
      })
        .on('error', reject)
        .end()
    })
    expect(hostStatus).toBe(403)
  })

  it('rejects bodies over 256 KB with 413 and leaves the page alone', async () => {
    const before = await (await call('GET', '/tile')).text()
    const res = await call('PUT', '/tile', 'x'.repeat(MAX_BODY_BYTES + 1))
    expect(res.status).toBe(413)
    expect(await (await call('GET', '/tile')).text()).toBe(before)
    expect((await call('PUT', '/tile', '<p>'.padEnd(MAX_BODY_BYTES, 'x'))).status).toBe(204)
  })

  it('POST /tile/reset restores the default page', async () => {
    expect((await call('POST', '/tile/reset')).status).toBe(204)
    const body = await (await call('GET', '/tile')).text()
    expect(body).toContain('id="face"')
    expect(body).toContain('id="status"')
  })

  it('signals reach the page (loudness, state, captions) at no more than 30 evaluations a second', async () => {
    const calls0 = tile.signalCalls
    const t0 = performance.now()
    for (let i = 0; i < 300; i++) {
      tile.setSignals({ loud: (i % 10) / 10, state: 'speaking', captions: ['one', `line ${i}`] })
      await new Promise((r) => setTimeout(r, 3))
    }
    await new Promise((r) => setTimeout(r, 200))
    const secs = (performance.now() - t0) / 1000
    expect(tile.signalCalls - calls0).toBeLessThanOrEqual(Math.ceil(30 * secs) + 1)
    const seen = await tile.page.evaluate(() => ({
      loud: document.documentElement.style.getPropertyValue('--loud'),
      state: document.documentElement.dataset.state,
      status: document.getElementById('status')!.textContent,
      caps: [...document.querySelectorAll('#captions .cap')].map((e) => e.textContent)
    }))
    expect(seen).toEqual({ loud: '0.900', state: 'speaking', status: 'speaking', caps: ['one', 'line 299'] })
  })

  it('loads only local content: the CSP stops remote images and fetches, the route guard aborts anything else', async () => {
    await call('PUT', '/tile', '<img id="r" src="https://example.com/x.png"><div id="status" data-bind="status"></div>')
    const reached = await tile.page.evaluate(async () =>
      fetch('https://example.com/').then(
        () => true,
        () => false
      )
    )
    expect(reached).toBe(false)
    const other = await tile.context.newPage()
    await expect(other.goto('http://example.com/')).rejects.toThrow(/BLOCKED_BY_CLIENT/)
    await other.close()
    expect(tile.blocked).toContain('http://example.com/')
    await call('POST', '/tile/reset')
  })

  it('a still page still yields frames on the 15 fps clock', async () => {
    const times: number[] = []
    const clock = tile.startVideo(() => times.push(performance.now()), 15)
    await new Promise((r) => setTimeout(r, 2000))
    clock.stop()
    expect(times.length).toBeGreaterThanOrEqual(28)
  })
})
