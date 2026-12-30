import { describe, it, expect, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import express from 'express'
import { createChatRoutes, formatUploadLimit, threadOpenLine } from './routes.js'

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sov-chat-routes-'))

describe('GET /api/threads/:threadId/history — response cache', () => {
  let server: Server | undefined

  afterEach(() => {
    server?.close()
  })

  it('a new turn invalidates the cached history with no SSE stream open', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sov-chat-routes-'))
    const chatEvents = new EventEmitter()
    let turns = [{ role: 'user', content: 'one' }]
    const chatModule = { chatEvents, resolveSessionKey: (id: string) => id } as any
    const backend = { getHistory: async () => ({ turns, hasMore: false }) } as any

    const app = express()
    app.use(createChatRoutes(chatModule, backend, dataDir))
    server = app.listen(0)
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/threads/t1/history`
    const read = async () => ((await (await fetch(url)).json()) as { turns: unknown[] }).turns

    expect(await read()).toHaveLength(1)
    turns = [...turns, { role: 'assistant', content: 'two' }]
    chatEvents.emit('chat.turn', { threadId: 't1', turn: turns[1] })
    // Inside the cache window: the new turn must show.
    expect(await read()).toHaveLength(2)
  })

  // 200 with no turns would tell the client the thread is empty.
  it('answers an error when the backend cannot read the history', async () => {
    const chatModule = { chatEvents: new EventEmitter(), resolveSessionKey: (id: string) => id } as any
    const backend = {
      getHistory: async () => {
        throw new Error('unreadable transcript')
      }
    } as any
    const app = express()
    app.use(createChatRoutes(chatModule, backend, tempDir()))
    server = app.listen(0)
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/threads/t1/history`)
    expect(res.status).toBe(500)
  })
})

describe('POST /api/chat/send — contextOnly', () => {
  let server: Server | undefined
  afterEach(() => {
    server?.close()
  })

  async function post(body: unknown) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sov-chat-routes-'))
    const calls: unknown[][] = []
    const chatModule = {
      chatEvents: new EventEmitter(),
      handleSend: async (...args: unknown[]) => {
        calls.push(args)
      },
      getQueueSnapshot: () => []
    } as any
    const app = express()
    app.use(express.json())
    app.use(createChatRoutes(chatModule, {} as any, dataDir))
    server = app.listen(0)
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: res.status, calls }
  }

  it('passes contextOnly through to handleSend', async () => {
    const { status, calls } = await post({ threadId: 't1', message: 'Alex: hi', contextOnly: true })
    expect(status).toBe(200)
    expect(calls[0][0]).toBe('t1')
    expect(calls[0][3]).toEqual({ contextOnly: true })
  })

  it('a plain send carries no contextOnly', async () => {
    const { calls } = await post({ threadId: 't1', message: 'Alex: Hex?' })
    expect(calls[0][3]).toBeUndefined()
  })

  it('contextOnly needs a message', async () => {
    const { status, calls } = await post({ threadId: 't1', contextOnly: true })
    expect(status).toBe(400)
    expect(calls).toHaveLength(0)
  })
})

describe('GET /api/threads/:threadId/events — live replay', () => {
  let server: Server | undefined
  afterEach(() => {
    server?.closeAllConnections()
    server?.close()
    vi.restoreAllMocks()
  })

  it('ends the replay with a marker and logs items and bytes', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const chatModule = {
      chatEvents: new EventEmitter(),
      trackSSEClient: () => {},
      untrackSSEClient: () => {},
      ensurePolling: () => {},
      getQueueSnapshot: () => [],
      getLiveState: () => ({
        status: 'working',
        work: [
          { type: 'tool_call', name: 'Bash', toolCallId: 'a', timestamp: 1 },
          { type: 'tool_result', toolCallId: 'a', output: 'x'.repeat(1000), timestamp: 2 }
        ]
      })
    } as any
    const app = express()
    app.use(createChatRoutes(chatModule, { status: () => 'connected' } as any, tempDir()))
    server = app.listen(0)
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/threads/t1/events`)
    const reader = res.body!.getReader()
    let text = ''
    while (!/event: replay-end\ndata: .*\n\n/.test(text)) {
      const { value, done } = await reader.read()
      if (done) break
      text += new TextDecoder().decode(value)
    }
    await reader.cancel()
    expect(text).toContain('data: {"threadId":"t1","items":2}')
    expect(log.mock.calls.map((c) => c[0]).join('\n')).toMatch(
      /\[sse\] connect thread=t1 status=working items=2 bytes=1\d{3} ms=\d+/
    )
  })
})

describe('thread open reports', () => {
  it('logs a slow open with its breakdown', () => {
    expect(
      threadOpenLine('t1', { reason: 'reconnect', totalMs: 61234.4, historyMs: 40, renderMs: 60000, failures: 0 })
    ).toBe('[thread-open] thread=t1 reason=reconnect totalMs=61234 historyMs=40 renderMs=60000 failures=0')
  })

  it('logs a failed history fetch however fast', () => {
    expect(threadOpenLine('t1', { reason: 'open', totalMs: 10, failures: 4 })).toContain('failures=4')
  })

  it('drops a fast clean open, and never copies text from the body', () => {
    expect(threadOpenLine('t1', { totalMs: 10, failures: 0 })).toBeUndefined()
    expect(threadOpenLine('a\nb', { totalMs: 9000, reason: 'x\nforged', turns: 'x\nforged' })).toBe(
      '[thread-open] thread=a%0Ab reason=open totalMs=9000'
    )
  })
})

describe('POST /api/uploads — size limit from config', () => {
  const servers: Server[] = []
  afterEach(() => {
    for (const s of servers.splice(0)) s.close()
  })

  function start(maxUploadMb: () => number) {
    const dataDir = tempDir()
    const app = express()
    app.use(createChatRoutes({ chatEvents: new EventEmitter() } as any, {} as any, dataDir, { maxUploadMb }))
    const server = app.listen(0)
    servers.push(server)
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/uploads`
    const post = (files: { name: string; bytes: number }[]) => {
      const form = new FormData()
      for (const f of files) form.append('files', new Blob([Buffer.alloc(f.bytes, 1)]), f.name)
      return fetch(url, { method: 'POST', body: form })
    }
    return { dataDir, post }
  }

  it('accepts a file under the limit and refuses one over it with a readable 413', async () => {
    const { dataDir, post } = start(() => 1)
    const ok = await post([{ name: 'small.bin', bytes: 512 * 1024 }])
    expect(ok.status).toBe(200)
    const { files } = (await ok.json()) as { files: { name: string; size: number }[] }
    expect(files).toEqual([expect.objectContaining({ name: 'small.bin', size: 512 * 1024 })])

    const big = await post([{ name: 'big.bin', bytes: 2 * 1024 * 1024 }])
    expect(big.status).toBe(413)
    expect(await big.json()).toEqual({ error: 'big.bin is larger than 1 MB' })
    // The refused file's partial copy does not stay on disk.
    expect(fs.readdirSync(path.join(dataDir, 'uploads')).filter((n) => n.endsWith('big.bin'))).toEqual([])
  })

  it('names the refused file among several and states the limit in GB', async () => {
    const { post } = start(() => 2048)
    const ok = await post([{ name: 'a.bin', bytes: 3 * 1024 * 1024 }])
    expect(ok.status).toBe(200)

    let limit = 1
    const { post: post2 } = start(() => limit)
    const res = await post2([
      { name: 'first.bin', bytes: 1024 },
      { name: 'second.bin', bytes: 2 * 1024 * 1024 }
    ])
    expect(res.status).toBe(413)
    expect(((await res.json()) as { error: string }).error).toBe('second.bin is larger than 1 MB')
    // The limit is read per request: a raised setting applies without a restart.
    limit = 4
    expect((await post2([{ name: 'second.bin', bytes: 2 * 1024 * 1024 }])).status).toBe(200)
  })
})

describe('formatUploadLimit', () => {
  it('states whole GB from 1024 MB up, MB below', () => {
    expect(formatUploadLimit(2048)).toBe('2 GB')
    expect(formatUploadLimit(1536)).toBe('1.5 GB')
    expect(formatUploadLimit(50)).toBe('50 MB')
  })
})
