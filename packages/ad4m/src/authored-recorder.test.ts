import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { BusEvent, EventBus } from '@sovereign/core'
import { createAuthoredStore } from './authored.js'
import { startAuthoredRecorder } from './authored-recorder.js'

function fakeBus() {
  const handlers: Array<(e: BusEvent) => void> = []
  const bus = {
    on: (_pattern: string, h: (e: BusEvent) => void) => {
      handlers.push(h)
      return () => handlers.splice(handlers.indexOf(h), 1)
    }
  } as unknown as EventBus
  const send = (payload: unknown) =>
    handlers.forEach((h) => h({ type: 'chat.work', source: 'chat', timestamp: '', payload } as BusEvent))
  return { bus, send, count: () => handlers.length }
}

const setup = () => {
  const store = createAuthoredStore({
    file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rec-')), 'a.json'),
    retainMs: 3_600_000
  })
  const { bus, send, count } = fakeBus()
  const stop = startAuthoredRecorder(bus, store)
  return { store, send, stop, count }
}

const call = (threadId: string, name: string, id: string, input: object) => ({
  sessionKey: threadId,
  threadId,
  work: { type: 'tool_call', name, input: JSON.stringify(input), toolCallId: id }
})
const result = (threadId: string, id: string, output: object | string) => ({
  sessionKey: threadId,
  threadId,
  work: { type: 'tool_result', output: typeof output === 'string' ? output : JSON.stringify(output), toolCallId: id }
})

describe('startAuthoredRecorder', () => {
  it('records the thread, perspective, parent and instance of a message a thread created', () => {
    const { store, send } = setup()
    send(
      call('t-1', 'mcp__ad4m__instance_create', 'c1', { perspective_id: 'p1', class_name: 'TextBlock', parent: 'chan' })
    )
    send(result('t-1', 'c1', { created: true, perspective_id: 'p1', base_uri: 'we://m1', parent: 'chan' }))
    expect(store.byInstance('p1', 'we://m1')).toMatchObject({ threadId: 't-1', parent: 'chan' })
  })

  it('keeps two threads apart when their calls interleave', () => {
    const { store, send } = setup()
    send(call('t-1', 'mcp__ad4m__instance_create', 'a', { perspective_id: 'p1', parent: 'chan' }))
    send(call('t-2', 'mcp__ad4m__message_create', 'b', { perspective_id: 'p1', parent: 'chan' }))
    send(result('t-2', 'b', { created: true, perspective_id: 'p1', expression_address: 'we://m2' }))
    send(result('t-1', 'a', { created: true, perspective_id: 'p1', base_uri: 'we://m1' }))
    expect(store.byInstance('p1', 'we://m1')?.threadId).toBe('t-1')
    expect(store.byInstance('p1', 'we://m2')?.threadId).toBe('t-2')
  })

  it('records nothing for a failed create, another tool, or a result with no call', () => {
    const { store, send } = setup()
    send(call('t-1', 'mcp__ad4m__instance_create', 'c1', { perspective_id: 'p1' }))
    send(result('t-1', 'c1', 'Error creating subject: nope'))
    send(call('t-1', 'mcp__ad4m__instance_query', 'c2', { perspective_id: 'p1' }))
    send(result('t-1', 'c2', { created: true, perspective_id: 'p1', base_uri: 'we://q' }))
    send(result('t-1', 'orphan', { created: true, perspective_id: 'p1', base_uri: 'we://o' }))
    expect(store.inParent('p1', 'chan')).toEqual([])
    for (const uri of ['we://q', 'we://o']) expect(store.byInstance('p1', uri)).toBeUndefined()
  })

  it('takes the thread from the session key when the event carries none', () => {
    const { store, send } = setup()
    send({
      sessionKey: 'agent:main:thread:t-9',
      work: { type: 'tool_call', name: 'mcp__ad4m__instance_create', input: '{}', toolCallId: 'c' }
    })
    send({
      sessionKey: 'agent:main:thread:t-9',
      work: {
        type: 'tool_result',
        output: JSON.stringify({ created: true, perspective_id: 'p1', base_uri: 'we://m' }),
        toolCallId: 'c'
      }
    })
    expect(store.byInstance('p1', 'we://m')?.threadId).toBe('t-9')
  })

  it('stops listening when unsubscribed', () => {
    const { send, stop, count } = setup()
    expect(count()).toBe(1)
    stop()
    expect(count()).toBe(0)
    send(call('t-1', 'mcp__ad4m__instance_create', 'c1', { perspective_id: 'p1' }))
  })
})
