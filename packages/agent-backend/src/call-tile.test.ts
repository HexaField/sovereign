// The one client of a call's tile edit API, against that API's real HTTP server.

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import { createTileServer, listen, type TileTarget } from '../../call-presence/src/tile-server.js'
import { callTile } from './call-tile.js'

const DEFAULT_BODY = '<div id="card" class="card"></div>'
let body: string
const patched: Array<[string, string]> = []
let server: Server
let url: string
const others: Server[] = []

const target: TileTarget = {
  html: async () => body,
  setBody: async (html) => {
    body = html
  },
  patch: async (id, html) => {
    if (id !== 'card' && id !== 'a b') return false
    patched.push([id, html])
    return true
  },
  reset: async () => {
    body = DEFAULT_BODY
  }
}

beforeEach(async () => {
  body = DEFAULT_BODY
  patched.length = 0
  server = createTileServer(target)
  url = `http://127.0.0.1:${await listen(server, 0)}`
})
afterEach(() => {
  for (const s of [server, ...others.splice(0)]) {
    s.closeAllConnections()
    s.close()
  }
})

/** A server with its own behaviour, for answers the tile API never gives. */
async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const s = createServer(handler!)
  others.push(s)
  return `http://127.0.0.1:${await listen(s, 0)}`
}

describe('callTile', () => {
  it('get returns the tile HTML', async () => {
    expect(await callTile(url, { action: 'get' })).toEqual({ content: DEFAULT_BODY })
  })

  it('set replaces the body, reset restores it', async () => {
    expect((await callTile(url, { action: 'set', html: '<p>hi</p>' })).error).toBeUndefined()
    expect(body).toBe('<p>hi</p>')
    expect((await callTile(url, { action: 'reset' })).error).toBeUndefined()
    expect(body).toBe(DEFAULT_BODY)
  })

  it('patch changes the element with that id', async () => {
    const res = await callTile(url, { action: 'patch', id: 'a b', html: '<div id="a b">x</div>' })
    expect(res.error).toBeUndefined()
    expect(res.content).toMatch(/a b/)
    expect(patched).toEqual([['a b', '<div id="a b">x</div>']])
  })

  it('reports an unknown element id', async () => {
    const res = await callTile(url, { action: 'patch', id: 'nope', html: '<p/>' })
    expect(res.error).toMatch(/no element with id "nope"/)
  })

  it.each([
    [{}, /action/],
    [{ action: 'delete' }, /action/],
    [{ action: 'set' }, /html/],
    [{ action: 'set', html: '  ' }, /html/],
    [{ action: 'set', html: 7 }, /html/],
    [{ action: 'patch', html: '<p/>' }, /id/],
    [{ action: 'patch', id: '..', html: '<p/>' }, /id/],
    [{ action: 'patch', id: 'card' }, /html/]
  ])('refuses %j without calling the tile', async (input, message) => {
    const res = await callTile(url, input as Record<string, unknown>)
    expect(res.error).toMatch(message)
    expect(body).toBe(DEFAULT_BODY)
    expect(patched).toEqual([])
  })

  it('refuses HTML over the size cap without sending it', async () => {
    const res = await callTile(url, { action: 'set', html: 'x'.repeat(64 * 1024 + 1) })
    expect(res.error).toMatch(/too large/)
    expect(body).toBe(DEFAULT_BODY)
  })

  it('caps what get returns', async () => {
    body = 'y'.repeat(100_000)
    const res = await callTile(url, { action: 'get' })
    expect(res.content.length).toBeLessThan(9000)
    expect(res.content).toMatch(/truncated/)
  })

  it('stops reading an endless response', async () => {
    const endless = await serve((_req, res) => {
      res.writeHead(200)
      const chunk = 'z'.repeat(64 * 1024)
      const pump = () => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once('drain', pump)
      }
      pump()
    })
    const res = await callTile(endless, { action: 'get' })
    expect(res.content.length).toBeLessThan(9000)
  })

  it('reports a refusal of the tile API', async () => {
    const refusing = await serve((_req, res) => res.writeHead(415).end('send text/html or text/plain\n'))
    expect((await callTile(refusing, { action: 'reset' })).error).toMatch(/415.*send text\/html/)
  })

  it('does not follow a redirect off the tile URL', async () => {
    const redirecting = await serve((_req, res) => res.writeHead(307, { location: `${url}/tile` }).end())
    expect((await callTile(redirecting, { action: 'set', html: '<p/>' })).error).toBeTruthy()
    expect(body).toBe(DEFAULT_BODY)
  })

  it('returns an error, never throws, when nothing answers', async () => {
    expect((await callTile('http://127.0.0.1:1', { action: 'get' })).error).toMatch(/tile/)
    const silent = await serve(() => {})
    expect((await callTile(silent, { action: 'get' }, 100)).error).toMatch(/tile/)
  })
})
