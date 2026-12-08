// The open files of a thread: what PATCH /api/threads/:key accepts, that the
// list is stored with the thread and sent to every client, and that opening a
// file is not activity.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import express from 'express'
import request from 'supertest'
import { createEventBus } from '@sovereign/core'
import type { EventBus } from '@sovereign/core'
import { MAX_OPEN_FILES, parseOpenFiles } from './open-files.js'
import { createThreadManager } from './threads.js'
import { createThreadRoutes } from './routes.js'
import { registerThreadsWs } from './ws.js'
import type { ThreadManager } from './types.js'

const PAST = 1_000_000

describe('parseOpenFiles', () => {
  const numbered = (n: number) => Array.from({ length: n }, (_, i) => `/w/${i}.ts`)

  it('takes absolute paths with an active one among them, or none active', () => {
    const value = { paths: ['/w/a.ts', '/w/b.md'], active: '/w/b.md' }
    expect(parseOpenFiles(value)).toEqual({ openFiles: value })
    expect(parseOpenFiles({ paths: ['/w/a.ts'], active: null })).toEqual({
      openFiles: { paths: ['/w/a.ts'], active: null }
    })
    expect(parseOpenFiles({ paths: [], active: null })).toEqual({ openFiles: { paths: [], active: null } })
  })

  it('keeps each path once, in the order first given', () => {
    expect(parseOpenFiles({ paths: ['/w/b', '/w/a', '/w/b', '/w/a'], active: '/w/a' })).toEqual({
      openFiles: { paths: ['/w/b', '/w/a'], active: '/w/a' }
    })
  })

  it('keeps at most the cap, dropping the earliest paths', () => {
    const paths = numbered(MAX_OPEN_FILES + 2)
    expect(MAX_OPEN_FILES).toBe(50)
    const last = paths[paths.length - 1]
    expect(parseOpenFiles({ paths, active: last })).toEqual({
      openFiles: { paths: paths.slice(2), active: last }
    })
  })

  it('never drops the active path for the cap', () => {
    const paths = numbered(MAX_OPEN_FILES + 2)
    expect(parseOpenFiles({ paths, active: paths[0] })).toEqual({
      openFiles: { paths: [paths[0], ...paths.slice(3)], active: paths[0] }
    })
  })

  it.each([
    ['not an object', 'x'],
    ['an array', ['/w/a']],
    ['null', null],
    ['no paths', { active: null }],
    ['paths not an array', { paths: '/w/a', active: null }],
    ['a relative path', { paths: ['/w/a', 'src/b.ts'], active: null }],
    ['a home path', { paths: ['~/notes.md'], active: null }],
    ['an empty path', { paths: [''], active: null }],
    ['a path that is not a string', { paths: [7], active: null }],
    ['an active path that is not open', { paths: ['/w/a'], active: '/w/b' }],
    ['no active field', { paths: ['/w/a'] }],
    ['an active field that is not a string', { paths: ['/w/a'], active: 0 }]
  ])('refuses %s', (_what, value) => {
    expect(parseOpenFiles(value)).toEqual({ error: expect.stringContaining('openFiles') })
  })
})

describe('a thread’s open files', () => {
  let dataDir: string
  let bus: EventBus
  let tm: ThreadManager
  let app: express.Express
  /** What the `threads` WS channel sent, as it goes on the wire. */
  let sent: Array<{ type: string; payload: { threadId: string; patch: Record<string, unknown> } }>
  let id: string

  const files = { paths: ['/w/a.ts', '/w/b.md'], active: '/w/b.md' }
  const patch = (body: object, key = id) => request(app).patch(`/api/threads/${key}`).send(body)
  const onDisk = () =>
    JSON.parse(fs.readFileSync(path.join(dataDir, 'threads.json'), 'utf-8')).threads.find(
      (t: { id: string }) => t.id === id
    )
  const reloaded = () => createThreadManager(createEventBus(dataDir), dataDir).get(id)!

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-open-files-'))
    bus = createEventBus(dataDir)
    tm = createThreadManager(bus, dataDir)
    app = express()
    app.use(express.json())
    app.use(createThreadRoutes(tm, { forward: () => undefined } as never))
    sent = []
    registerThreadsWs(
      {
        registerChannel: () => {},
        broadcastToChannel: (_channel, msg) => {
          sent.push(JSON.parse(JSON.stringify(msg)))
        }
      },
      tm,
      bus
    )
    id = tm.create({ label: 'files' }).id
    tm.get(id)!.lastActivity = PAST
    sent = []
  })

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it('is set by PATCH, returned by GET, and kept across a restart', async () => {
    const res = await patch({ openFiles: files })
    expect(res.status).toBe(200)
    expect(res.body.thread.openFiles).toEqual(files)
    expect((await request(app).get(`/api/threads/${id}`)).body.thread.openFiles).toEqual(files)
    expect(onDisk().openFiles).toEqual(files)
    expect(reloaded().openFiles).toEqual(files)
  })

  it('goes to every client as a thread.updated patch', async () => {
    await patch({ openFiles: files })
    expect(sent).toHaveLength(1)
    expect(sent[0]!.type).toBe('thread.updated')
    expect(sent[0]!.payload).toEqual({ threadId: id, patch: { openFiles: files } })
  })

  it('stores and sends the normalised list', async () => {
    await patch({ openFiles: { paths: ['/w/a.ts', '/w/a.ts'], active: '/w/a.ts' } })
    const want = { paths: ['/w/a.ts'], active: '/w/a.ts' }
    expect(tm.get(id)!.openFiles).toEqual(want)
    expect(sent[0]!.payload.patch.openFiles).toEqual(want)
  })

  it('does not move lastActivity', async () => {
    await patch({ openFiles: files })
    await patch({ openFiles: { ...files, active: '/w/a.ts' } })
    await patch({ openFiles: null })
    expect(tm.get(id)!.lastActivity).toBe(PAST)
    expect(onDisk().lastActivity).toBe(PAST)
    expect(sent.map((m) => Object.keys(m.payload.patch))).toEqual([['openFiles'], ['openFiles'], ['openFiles']])
  })

  it('is cleared by null, and left alone by a PATCH without it', async () => {
    await patch({ openFiles: files })
    await patch({ label: 'renamed' })
    expect(tm.get(id)!.openFiles).toEqual(files)
    const res = await patch({ openFiles: null })
    expect(res.body.thread).not.toHaveProperty('openFiles')
    expect(sent[sent.length - 1]!.payload.patch).toEqual({ openFiles: null })
    expect(onDisk()).not.toHaveProperty('openFiles')
  })

  it('refuses a bad value with 400, changing and sending nothing', async () => {
    await patch({ openFiles: files })
    sent = []
    for (const openFiles of [
      { paths: ['relative.ts'], active: null },
      { paths: ['/w/a.ts'], active: '/w/other.ts' },
      'x'
    ]) {
      const res = await patch({ label: 'must not apply', openFiles })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('openFiles')
    }
    expect(tm.get(id)!.openFiles).toEqual(files)
    expect(tm.get(id)!.label).toBe('files')
    expect(sent).toEqual([])
  })

  it('answers 404 for an unknown thread', async () => {
    expect((await patch({ openFiles: files }, 'no-such-thread')).status).toBe(404)
  })

  it('drops a stored value that does not read', async () => {
    await patch({ openFiles: files })
    const file = path.join(dataDir, 'threads.json')
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'))
    data.threads[0].openFiles = { paths: ['relative.ts'], active: null }
    fs.writeFileSync(file, JSON.stringify(data))
    expect(reloaded().openFiles).toBeUndefined()
    expect(reloaded().label).toBe('files')
  })
})
