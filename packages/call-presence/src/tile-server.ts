/**
 * The participant's local API (its tile, and leaving the call), on 127.0.0.1 only:
 *
 *   GET   /tile        the current HTML of the tile body (text/html)
 *   PUT   /tile        body = full HTML of the tile body, morphed into the live page   -> 204
 *   PATCH /tile/:id    body = HTML of one element, morphed in place                    -> 204, 404 no such id
 *   POST  /tile/reset  back to the default page                                        -> 204
 *   POST  /leave       leave the call once what is being said has been heard          -> 202
 *
 * Bodies are text (text/html or text/plain) and at most 256 KB (413 beyond that). A Host header that is not
 * a loopback name is refused (403), against DNS rebinding.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export const MAX_BODY_BYTES = 256 * 1024

export interface TileTarget {
  html(): Promise<string>
  setBody(html: string): Promise<void>
  patch(id: string, html: string): Promise<boolean>
  reset(): Promise<void>
}

class TooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0)
    if (declared > MAX_BODY_BYTES) {
      req.resume()
      return reject(new TooLarge())
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0
        return
      }
      chunks.push(c)
    })
    req.on('end', () =>
      size > MAX_BODY_BYTES ? reject(new TooLarge()) : resolve(Buffer.concat(chunks).toString('utf8'))
    )
    req.on('error', reject)
  })
}

function reply(res: ServerResponse, status: number, body = '', type = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    connection: 'close',
    'cache-control': 'no-store'
  })
  res.end(body)
}

export function createTileServer(target: TileTarget, onLeave?: () => void): Server {
  return createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? '').replace(/:\d+$/, '')
      if (host !== '127.0.0.1' && host !== 'localhost') return reply(res, 403, 'forbidden host\n')
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const method = req.method ?? 'GET'

      if (path === '/tile') {
        if (method === 'GET') return reply(res, 200, await target.html(), 'text/html; charset=utf-8')
        if (method !== 'PUT') return reply(res, 405, 'GET or PUT\n')
        const body = await readTextBody(req, res)
        if (body === null) return
        await target.setBody(body)
        return reply(res, 204)
      }
      if (path === '/tile/reset') {
        if (method !== 'POST') return reply(res, 405, 'POST\n')
        req.resume()
        await target.reset()
        return reply(res, 204)
      }
      const m = /^\/tile\/([^/]+)$/.exec(path)
      if (m) {
        if (method !== 'PATCH') return reply(res, 405, 'PATCH\n')
        const body = await readTextBody(req, res)
        if (body === null) return
        const ok = await target.patch(decodeURIComponent(m[1]), body)
        return reply(res, ok ? 204 : 404, ok ? '' : 'no element with that id\n')
      }
      if (path === '/leave' && onLeave) {
        if (method !== 'POST') return reply(res, 405, 'POST\n')
        req.resume()
        reply(res, 202)
        return onLeave()
      }
      reply(res, 404, 'not found\n')
    } catch (e) {
      if (e instanceof TooLarge) return reply(res, 413, `body over ${MAX_BODY_BYTES} bytes\n`)
      reply(res, 400, `${e instanceof Error ? e.message : String(e)}\n`)
    }
  })
}

/** The request body as text, or null after answering 415 (not text) or 400 (empty). */
async function readTextBody(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
  const type = (req.headers['content-type'] ?? 'text/plain').split(';')[0].trim().toLowerCase()
  if (type !== 'text/html' && type !== 'text/plain') {
    req.resume()
    reply(res, 415, 'send text/html or text/plain\n')
    return null
  }
  const body = await readBody(req)
  if (!body.trim()) {
    reply(res, 400, 'empty body\n')
    return null
  }
  return body
}

export function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })
}
