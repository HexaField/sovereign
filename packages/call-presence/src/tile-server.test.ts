import { request } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTileServer, listen, type TileTarget } from './tile-server.ts'

describe('POST /leave', () => {
  const target: TileTarget = {
    html: async () => '',
    setBody: async () => {},
    patch: async () => true,
    reset: async () => {}
  }
  const leave = vi.fn()
  let server: ReturnType<typeof createTileServer>
  let port: number

  beforeEach(async () => {
    leave.mockReset()
    server = createTileServer(target, leave)
    port = await listen(server, 0)
  })
  afterEach(() => void server.close())

  const call = (method: string, host = '127.0.0.1') =>
    new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path: '/leave', method, headers: { host } }, (res) => {
        res.resume()
        resolve(res.statusCode!)
      })
        .on('error', reject)
        .end()
    })

  it('answers 202 and asks the participant to leave', async () => {
    expect(await call('POST')).toBe(202)
    expect(leave).toHaveBeenCalledTimes(1)
  })

  it('takes POST alone, from a loopback name alone', async () => {
    expect(await call('GET')).toBe(405)
    expect(await call('POST', 'attacker.example')).toBe(403)
    expect(leave).not.toHaveBeenCalled()
  })
})
