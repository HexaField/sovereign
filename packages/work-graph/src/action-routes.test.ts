// Actions through the forge service and its routes: open (what, why, how), list by
// status, edit, done and drop (nothing is sent), ask (one message to the action's
// thread with its what, why and how; none without a thread), the voice note that
// asks the thread to fill in why and how, and a restart through the meta store.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus, type Action, type BusEvent } from '@sovereign/core'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { formatActionFill, formatActionQuestion, membraneOfActionId } from './actions.js'
import { createForgeRouter } from './routes.js'
import { createForgeService, type ForgeService } from './service.js'
import { createFakeForge, createTestTaskPort, type TestTaskPort } from './testing.js'

const NOW = Date.parse('2026-10-30T12:00:00Z')

describe('actions', () => {
  let tmp: string
  let port: TestTaskPort
  let service: ForgeService
  let app: express.Express
  let sent: Array<{ threadId: string; text: string }>
  let failFor: string | null
  let events: BusEvent[]
  let clock: number

  function make() {
    port = createTestTaskPort(path.join(tmp, 'tasks'))
    const bus = createEventBus(path.join(tmp, 'bus'))
    bus.on('forge.updated', (e) => void events.push(e))
    service = createForgeService({
      dataDir: path.join(tmp, 'data'),
      config: () => ({ enabled: true, repos: {} }),
      scope: {
        getMembrane: () => undefined,
        listMembranes: () => [],
        getOrg: () => undefined,
        listProjects: () => []
      },
      forgeRegistry: { forgeFor: () => createFakeForge() },
      tasks: port,
      bus,
      threads: {
        createThread: async () => 'thread-new',
        sendToThread: async (threadId, text) => {
          if (threadId === failFor) throw new Error('thread is gone')
          sent.push({ threadId, text })
        },
        presence: () => undefined
      },
      now: () => (clock += 1000),
      log: () => {}
    })
    app = express()
    app.use(createForgeRouter(service, (_req, _res, next) => next()))
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-act-'))
    sent = []
    events = []
    failFor = null
    clock = NOW
    make()
  })
  afterEach(() => {
    service.stop()
    port.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const post = (body: object, url = '/api/forge/actions') => request(app).post(url).send(body)
  const open = async (
    body: object
  ): Promise<Action & { delivery?: { threadId: string; sent: boolean; error?: string } }> => {
    const res = await post({ membrane: 'acme', ...body })
    expect(res.status).toBe(201)
    return res.body
  }
  const list = async (q = ''): Promise<Action[]> =>
    (await request(app).get(`/api/forge/actions?membrane=acme${q}`)).body.actions
  const enc = (id: string) => encodeURIComponent(id)

  it('opens an action with what, why and how, lists newest first, and emits forge.updated', async () => {
    const a = await open({
      what: 'Rotate the\nsigning key',
      why: 'It expires **Friday**.',
      how: '1. Generate\n2. Deploy',
      source: { kind: 'plan', ref: 'plan:engine/plans/keys.md', label: 'Keys plan' },
      group: 'Keys',
      threadId: 'thread-a'
    })
    expect(a).toMatchObject({
      membrane: 'acme',
      what: 'Rotate the signing key',
      why: 'It expires **Friday**.',
      how: '1. Generate\n2. Deploy',
      source: { kind: 'plan', ref: 'plan:engine/plans/keys.md', label: 'Keys plan' },
      group: 'Keys',
      threadId: 'thread-a',
      status: 'open',
      createdBy: 'user'
    })
    expect(a.id).toMatch(/^forge-action:\/\/acme\/[0-9a-f-]{36}$/)
    expect(membraneOfActionId(a.id)).toBe('acme')
    const b = await open({ what: 'Renew the domain', why: 'Lapses soon', how: 'Pay at the registrar' })
    expect((await list()).map((x) => x.id)).toEqual([b.id, a.id])
    expect(
      await request(app)
        .get('/api/forge/actions?membrane=other')
        .then((r) => r.body.actions)
    ).toEqual([])
    expect(events.map((e) => e.payload)).toEqual([{ membrane: 'acme' }, { membrane: 'acme' }])
  })

  it('the route needs a what, and why and how too unless the action has a thread', async () => {
    expect((await post({ what: 'No membrane' })).status).toBe(400)
    expect((await post({ membrane: 'acme', what: ' ', threadId: 'thread-a' })).status).toBe(400)
    const noThread = await post({ membrane: 'acme', what: 'Alone', why: 'Because' })
    expect(noThread.status).toBe(400)
    expect(noThread.body.error).toMatch(/why and how are required/)
    expect((await post({ membrane: 'acme', what: 'Alone', how: 'Somehow' })).status).toBe(400)
    expect(
      (await post({ membrane: 'acme', what: 'q', threadId: 't', source: { kind: 'chat', ref: 'x' } })).status
    ).toBe(400)
    expect((await request(app).get('/api/forge/actions?membrane=acme&status=resolved')).status).toBe(400)
    // With a thread, a bare what is allowed: why and how stay empty.
    const bare = await open({ what: 'Just a note', threadId: 'thread-a' })
    expect(bare).toMatchObject({ what: 'Just a note', why: '', how: '' })
    // With why and how and no thread it is fine.
    expect(await open({ what: 'Full', why: 'w', how: 'h' })).toMatchObject({ why: 'w', how: 'h' })
    expect(sent).toEqual([])
  })

  it('the service itself accepts a what alone (the MCP tool is what requires all three)', async () => {
    const a = await service.actions.open('acme', { what: 'Only a what' })
    expect(a).toMatchObject({ why: '', how: '', status: 'open' })
    await expect(service.actions.open('acme', { what: ' ' })).rejects.toMatchObject({ status: 400 })
  })

  it('lists by status: open by default over HTTP, all by default in the service', async () => {
    const a = await open({ what: 'One', why: 'w', how: 'h' })
    const b = await open({ what: 'Two', why: 'w', how: 'h' })
    const c = await open({ what: 'Three', why: 'w', how: 'h' })
    await service.actions.close(a.id, 'done')
    await service.actions.close(b.id, 'dropped', 'No longer needed')
    expect((await list()).map((x) => x.id)).toEqual([c.id])
    expect((await list('&status=done')).map((x) => x.id)).toEqual([a.id])
    expect((await list('&status=dropped')).map((x) => x.id)).toEqual([b.id])
    expect((await list('&status=all')).map((x) => x.id)).toEqual([c.id, b.id, a.id])
    expect((await service.actions.list('acme')).length).toBe(3)
    expect((await service.actions.list('acme', 'open')).map((x) => x.id)).toEqual([c.id])
  })

  it('PATCH edits what, why, how, group and thread; null clears; unknown is 404', async () => {
    const a = await open({ what: 'Name it', why: 'w', how: 'h', group: 'Naming', threadId: 'thread-a' })
    const patch = (id: string, body: object) =>
      request(app)
        .patch(`/api/forge/actions/${enc(id)}`)
        .send({ membrane: 'acme', ...body })
    const edited = await patch(a.id, { what: 'Name  the\nthing', why: 'New why', how: 'New how', group: null })
    expect(edited.status).toBe(200)
    expect(edited.body).toMatchObject({ what: 'Name the thing', why: 'New why', how: 'New how', threadId: 'thread-a' })
    expect(edited.body.group).toBeUndefined()
    const cleared = await patch(a.id, { threadId: '', why: null })
    expect(cleared.body.threadId).toBeUndefined()
    expect(cleared.body.why).toBe('')
    expect((await patch(a.id, { what: ' ' })).status).toBe(400)
    expect((await patch(a.id, {})).status).toBe(400)
    expect((await patch('forge-action://acme/none', { what: 'x' })).status).toBe(404)
    expect((await patch(a.id, { membrane: 'other', what: 'x' })).status).toBe(404)
  })

  it('done and drop record the status and a note, send nothing, and cannot repeat', async () => {
    const a = await open({ what: 'One', why: 'w', how: 'h', threadId: 'thread-a' })
    const b = await open({ what: 'Two', why: 'w', how: 'h', threadId: 'thread-a' })
    events.length = 0
    const close = (id: string, body: object) =>
      post({ membrane: 'acme', ...body }, `/api/forge/actions/${enc(id)}/close`)
    const done = await close(a.id, { status: 'done', note: ' Finished in review ' })
    expect(done.status).toBe(200)
    expect(done.body).toMatchObject({ status: 'done', note: 'Finished in review' })
    expect(typeof done.body.doneAt).toBe('string')
    const dropped = await close(b.id, { status: 'dropped' })
    expect(dropped.body).toMatchObject({ status: 'dropped' })
    expect(dropped.body.note).toBeUndefined()
    expect(sent).toEqual([])
    expect(events.length).toBe(2)
    expect((await close(a.id, { status: 'done' })).status).toBe(409)
    expect((await close(a.id, { status: 'open' })).status).toBe(400)
    expect((await close('forge-action://acme/none', { status: 'done' })).status).toBe(404)
    expect((await close(a.id, { membrane: 'other', status: 'done' })).status).toBe(404)
  })

  it('ask sends the thread ONE message with the action id, what, why, how and the question', async () => {
    const a = await open({ what: 'Rotate key', why: 'It expires', how: 'Run the script', threadId: 'thread-a' })
    const res = await post(
      { membrane: 'acme', question: 'Is there a rollback?' },
      `/api/forge/actions/${enc(a.id)}/ask`
    )
    expect(res.status).toBe(200)
    expect(res.body.delivery).toEqual({ threadId: 'thread-a', sent: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].threadId).toBe('thread-a')
    expect(sent[0].text).toBe(
      [
        '[Question about an action]',
        `Action: ${a.id}`,
        'What: Rotate key',
        'Why: It expires',
        'How: Run the script',
        '',
        'Question: Is there a rollback?',
        '',
        'Answer in chat. If the answer changes the action, update it with action_update.'
      ].join('\n')
    )
    expect(sent[0].text).toMatch(/action_update/)
    // Asking does not close or change the action.
    expect((await list())[0]).toMatchObject({ id: a.id, status: 'open' })
  })

  it('an action with no thread cannot be asked: 400 with a clear error, nothing sent', async () => {
    const a = await open({ what: 'Loose', why: 'w', how: 'h' })
    const res = await post({ membrane: 'acme', question: 'Why?' }, `/api/forge/actions/${enc(a.id)}/ask`)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/no thread/i)
    expect(sent).toEqual([])
    const withThread = await open({ what: 'Tied', why: 'w', how: 'h', threadId: 'thread-a' })
    expect(
      (await post({ membrane: 'acme', question: ' ' }, `/api/forge/actions/${enc(withThread.id)}/ask`)).status
    ).toBe(400)
    expect(
      (await post({ membrane: 'acme', question: 'Q' }, `/api/forge/actions/${enc('forge-action://acme/none')}/ask`))
        .status
    ).toBe(404)
  })

  it('a thread that cannot be reached makes ask a 502 with the reason', async () => {
    const a = await open({ what: 'Tied', why: 'w', how: 'h', threadId: 'thread-gone' })
    failFor = 'thread-gone'
    const res = await post({ membrane: 'acme', question: 'Q?' }, `/api/forge/actions/${enc(a.id)}/ask`)
    expect(res.status).toBe(502)
    expect(res.body.error).toMatch(/thread is gone/)
  })

  it('fill asks the action thread to fill in why and how; without a thread nothing is sent', async () => {
    const withThread = await open({ what: 'Check the backups', threadId: 'thread-a', fill: true })
    expect(withThread).toMatchObject({ what: 'Check the backups', why: '', how: '', threadId: 'thread-a' })
    expect(withThread.delivery).toEqual({ threadId: 'thread-a', sent: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].text).toBe(formatActionFill(withThread))
    expect(sent[0].text).toMatch(/action_update/)
    expect(sent[0].text).toMatch(/Why: \(not filled in yet\)/)

    // No thread: the route needs why and how, so there is nothing to fill in.
    expect((await post({ membrane: 'acme', what: 'No thread', fill: true })).status).toBe(400)
    // Without `fill`, a bare note with a thread sends nothing.
    await open({ what: 'Quiet', threadId: 'thread-a' })
    expect(sent).toHaveLength(1)

    // A failed delivery still saves the action and reports the error.
    failFor = 'thread-gone'
    const failed = await open({ what: 'Unreached', threadId: 'thread-gone', fill: true })
    expect(failed.delivery).toMatchObject({
      threadId: 'thread-gone',
      sent: false,
      error: expect.stringMatching(/gone/)
    })
    expect((await list()).map((x) => x.what)).toContain('Unreached')
  })

  it('keeps actions across a restart', async () => {
    const a = await open({ what: 'One', why: 'w', how: 'h', group: 'G', threadId: 'thread-a' })
    const b = await open({ what: 'Two', why: 'w', how: 'h' })
    await service.actions.close(b.id, 'done', 'ok')
    service.stop()
    port.dispose()
    make()
    const all = await list('&status=all')
    expect(all.find((x) => x.id === a.id)).toEqual(a)
    expect(all.find((x) => x.id === b.id)).toMatchObject({ status: 'done', note: 'ok' })
  })

  it('formats a question with empty why and how as not filled in', () => {
    expect(formatActionQuestion({ id: 'forge-action://a/1', what: 'W', why: '', how: ' ' }, ' Q ')).toBe(
      [
        '[Question about an action]',
        'Action: forge-action://a/1',
        'What: W',
        'Why: (not filled in yet)',
        'How: (not filled in yet)',
        '',
        'Question: Q',
        '',
        'Answer in chat. If the answer changes the action, update it with action_update.'
      ].join('\n')
    )
  })
})
