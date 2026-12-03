import { describe, it, expect, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import express from 'express'
import { createChatRoutes } from './routes.js'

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
