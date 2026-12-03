import { describe, it, expect, vi } from 'vitest'
import type { CallHandlers, CallSpec } from '@sovereign/ad4m'
import type { ThreadInfo } from '@sovereign/core'
import { createCallInput, type CallsConfig } from './call-input.js'

const RECORD = 'ad4m://obj/abcdefghijklmnopqrstuvwx'
const waker = { mode: 'waker', perspective: 'p-1', record: RECORD }

function setup(calls: Partial<CallsConfig> = {}, connected = true) {
  const watched = new Map<string, { spec: CallSpec; handlers: CallHandlers }>()
  const unwatched: string[] = []
  const sent: Array<[string, string, boolean]> = []
  const reports: Array<[string, string]> = []
  const cfg: CallsConfig = { defaultInput: 'stt', addressNames: ['Hex'], followUpMs: 0, ...calls }
  const input = createCallInput({
    ad4m: {
      isConnected: () => connected,
      watchCall: (spec, handlers) => watched.set(spec.id, { spec, handlers }),
      unwatchCall: (id) => {
        unwatched.push(id)
        watched.delete(id)
      }
    },
    calls: () => cfg,
    send: async (t, text, contextOnly) => {
      sent.push([t, text, contextOnly])
    },
    report: (t, m) => reports.push([t, m])
  })
  const thread = (listen: ThreadInfo['listen']) => ({ id: 't-1', listen }) as ThreadInfo
  return { input, watched, unwatched, sent, reports, cfg, thread }
}

const line = (text: string, at = 1000, name = 'Alex') => ({
  address: `a-${at}-${text}`,
  author: 'did:x',
  name,
  text,
  at
})

describe('call input: validating listen', () => {
  it("stt keeps today's behaviour: nothing is subscribed", () => {
    const s = setup()
    expect(s.input.check('call', { mode: 'stt' })).toEqual({ ok: true, listen: { mode: 'stt' } })
    s.input.start(s.thread({ mode: 'stt' }))
    expect(s.watched.size).toBe(0)
  })

  it('mode missing takes calls.defaultInput', () => {
    expect(setup({ defaultInput: 'stt' }).input.check('call', {})).toEqual({ ok: true, listen: { mode: 'stt' } })
    expect(setup({ defaultInput: 'stt' }).input.check('call', undefined)).toEqual({ ok: true, listen: { mode: 'stt' } })
    expect(setup({ defaultInput: 'waker' }).input.check('call', { perspective: 'p-1', record: RECORD })).toEqual({
      ok: true,
      listen: waker
    })
  })

  it('a default of waker with no listen is a 400: perspective and record are needed', () => {
    expect(setup({ defaultInput: 'waker' }).input.check('call', undefined)).toMatchObject({ ok: false, status: 400 })
  })

  it('waker without a perspective or a record, or with a bad mode or record, is a 400', () => {
    const s = setup()
    for (const listen of [
      { mode: 'waker' },
      { mode: 'waker', perspective: 'p-1' },
      { mode: 'waker', record: RECORD },
      { mode: 'waker', perspective: '', record: RECORD },
      { mode: 'waker', perspective: 'p-1', record: 'not-a-record' },
      { mode: 'mic' },
      'waker'
    ]) {
      expect(s.input.check('call', listen)).toMatchObject({ ok: false, status: 400 })
    }
  })

  it('waker while AD4M is not connected (or absent) is a 409', () => {
    expect(setup({}, false).input.check('call', waker)).toMatchObject({ ok: false, status: 409 })
    const none = createCallInput({
      calls: () => ({ defaultInput: 'stt', addressNames: [], followUpMs: 0 }),
      send: async () => {},
      report: () => {}
    })
    expect(none.check('call', waker)).toMatchObject({ ok: false, status: 409 })
  })

  it('listen on a thread that is not a call thread is a 400; no listen there is fine', () => {
    const s = setup()
    expect(s.input.check(undefined, waker)).toMatchObject({ ok: false, status: 400 })
    expect(s.input.check(undefined, undefined)).toEqual({ ok: true, listen: undefined })
  })

  it('accepts a valid waker listen', () => {
    expect(setup().input.check('call', waker)).toEqual({ ok: true, listen: waker })
  })
})

describe('call input: lines', () => {
  it('subscribes call-<threadId> to the record', () => {
    const s = setup()
    s.input.start(s.thread(waker as any))
    expect(s.watched.get('call-t-1')?.spec).toEqual({ id: 'call-t-1', perspective: 'p-1', record: RECORD })
  })

  it('an addressed line starts a turn, any other line is context only; both are "Name: words"', async () => {
    const s = setup()
    s.input.start(s.thread(waker as any))
    s.watched.get('call-t-1')!.handlers.onLines([line('the build is red'), line('Hex, what is two plus two?', 2000)])
    await vi.waitFor(() => expect(s.sent).toHaveLength(2))
    expect(s.sent).toEqual([
      ['t-1', 'Alex: the build is red', true],
      ['t-1', 'Alex: Hex, what is two plus two?', false]
    ])
  })

  it('the follow-up window comes from config at each line', async () => {
    const s = setup({ followUpMs: 5000 })
    s.input.start(s.thread(waker as any))
    const h = s.watched.get('call-t-1')!.handlers
    h.onLines([line('Hex, status?', 1000), line('and the tests?', 3000), line('unrelated', 9000)])
    await vi.waitFor(() => expect(s.sent).toHaveLength(3))
    expect(s.sent.map((x) => x[2])).toEqual([false, false, true])
  })

  it('a failed send is reported on the thread and the next line still goes', async () => {
    const s = setup()
    let n = 0
    const input = createCallInput({
      ad4m: {
        isConnected: () => true,
        watchCall: (spec, h) => s.watched.set(spec.id, { spec, handlers: h }),
        unwatchCall: () => {}
      },
      calls: () => s.cfg,
      send: async (t, text, c) => {
        if (n++ === 0) throw new Error('thread has ended')
        s.sent.push([t, text, c])
      },
      report: (t, m) => s.reports.push([t, m])
    })
    input.start(s.thread(waker as any))
    s.watched.get('call-t-1')!.handlers.onLines([line('one'), line('two', 2000)])
    await vi.waitFor(() => expect(s.sent).toHaveLength(1))
    expect(s.reports[0][1]).toContain('thread has ended')
  })

  it('a subscription that fails is reported on the thread', () => {
    const s = setup()
    s.input.start(s.thread(waker as any))
    s.watched.get('call-t-1')!.handlers.onError('executor locked')
    expect(s.reports).toEqual([['t-1', 'call record subscription failed: executor locked']])
  })
})

describe('call input: ending', () => {
  it('stop unsubscribes, and a late line or error is dropped', async () => {
    const s = setup()
    s.input.start(s.thread(waker as any))
    const handlers = s.watched.get('call-t-1')!.handlers
    s.input.stop('t-1')
    expect(s.unwatched).toEqual(['call-t-1'])
    handlers.onLines([line('Hex, hello')])
    handlers.onError('late')
    await new Promise((r) => setTimeout(r, 10))
    expect(s.sent).toEqual([])
    expect(s.reports).toEqual([])
  })

  it('stopAll unsubscribes every call; stopping an unknown thread does nothing', () => {
    const s = setup()
    s.input.start({ id: 'a', listen: waker } as any)
    s.input.start({ id: 'b', listen: waker } as any)
    s.input.stop('zzz')
    s.input.stopAll()
    expect(s.unwatched.sort()).toEqual(['call-a', 'call-b'])
  })
})
