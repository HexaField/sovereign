import { describe, expect, it } from 'vitest'
import { decideRoute, replyTargets } from './routing.js'
import type { AuthoredRecord } from './authored.js'

const NOW = Date.parse('2026-12-16T12:00:00Z')
const rec = (over: Partial<AuthoredRecord>): AuthoredRecord => ({
  threadId: 't1',
  perspective: 'p1',
  instance: 'm1',
  parent: 'chan',
  at: NOW - 60_000,
  ...over
})
const base = {
  perspective: 'p1',
  parents: ['chan'],
  answered: [] as string[],
  windowMs: 600_000,
  now: NOW,
  enabled: true,
  threadExists: () => true
}
const store = (records: AuthoredRecord[]) => ({
  byInstance: (p: string, i: string) => records.find((r) => r.perspective === p && r.instance === i),
  inParent: (p: string, parent: string) =>
    records.filter((r) => r.perspective === p && r.parent === parent).sort((a, b) => b.at - a.at)
})

describe('decideRoute', () => {
  it('sends an explicit reply to the thread that wrote the answered message', () => {
    const d = decideRoute({ ...base, answered: ['m1'], store: store([rec({})]) })
    expect(d).toEqual({ kind: 'explicit', threadId: 't1', answered: 'm1', postedAt: NOW - 60_000 })
  })

  it('prefers the explicit reply over a more recent thread in the same parent', () => {
    const d = decideRoute({
      ...base,
      answered: ['m1'],
      store: store([rec({}), rec({ threadId: 't2', instance: 'm2', at: NOW - 1000 })])
    })
    expect(d).toMatchObject({ kind: 'explicit', threadId: 't1' })
  })

  it('sends a mention in a parent a thread wrote in recently to the newest such thread, as a probable reply', () => {
    const d = decideRoute({
      ...base,
      store: store([rec({}), rec({ threadId: 't2', instance: 'm2', at: NOW - 30_000 })])
    })
    expect(d).toEqual({ kind: 'probable', threadId: 't2', postedAt: NOW - 30_000 })
  })

  it('does not take a post older than the window as a probable reply', () => {
    const d = decideRoute({ ...base, store: store([rec({ at: NOW - 600_001 })]) })
    expect(d).toEqual({ kind: 'presence' })
  })

  it('still routes an explicit reply to a post older than the window', () => {
    const d = decideRoute({ ...base, answered: ['m1'], store: store([rec({ at: NOW - 86_400_000 })]) })
    expect(d).toMatchObject({ kind: 'explicit', threadId: 't1' })
  })

  it('goes to presence in a parent where no thread wrote, or with no parent', () => {
    expect(decideRoute({ ...base, parents: ['other'], store: store([rec({})]) })).toEqual({ kind: 'presence' })
    expect(decideRoute({ ...base, parents: [], store: store([rec({})]) })).toEqual({ kind: 'presence' })
  })

  it('does not match another perspective', () => {
    expect(decideRoute({ ...base, perspective: 'p2', store: store([rec({})]) })).toEqual({ kind: 'presence' })
  })

  it('skips a thread that no longer exists: the next one, else presence', () => {
    const records = [rec({ threadId: 'gone', instance: 'm2', at: NOW - 1000 }), rec({})]
    const threadExists = (id: string) => id !== 'gone'
    expect(decideRoute({ ...base, threadExists, store: store(records) })).toMatchObject({
      kind: 'probable',
      threadId: 't1'
    })
    expect(decideRoute({ ...base, threadExists: () => false, store: store(records) })).toEqual({ kind: 'presence' })
    expect(decideRoute({ ...base, answered: ['m2'], threadExists, store: store(records) })).toMatchObject({
      kind: 'probable',
      threadId: 't1'
    })
  })

  it('goes to presence when routing is off', () => {
    expect(decideRoute({ ...base, enabled: false, answered: ['m1'], store: store([rec({})]) })).toEqual({
      kind: 'presence'
    })
  })
})

describe('replyTargets', () => {
  const link = (source: string, predicate: string, target: string) => ({ source, predicate, target })

  it('reads respondsTo and inThread links from the message', () => {
    const out = replyTargets('msg', {
      outgoing: [
        link('msg', 'we://responds_to', 'm1'),
        link('msg', 'we://inThread', 'm0'),
        link('msg', 'we://text', 'literal://string:hi')
      ],
      incoming: []
    })
    expect(out).toEqual(['m1', 'm0'])
  })

  it('reads a response link that hangs the message off what it answers (WE: we://response)', () => {
    const out = replyTargets('msg', {
      outgoing: [],
      incoming: [link('m1', 'we://response', 'msg'), link('chan', 'ad4m://has_child', 'msg')]
    })
    expect(out).toEqual(['m1'])
  })

  it('lists each answered message once', () => {
    const out = replyTargets('msg', {
      outgoing: [link('msg', 'we://respondsTo', 'm1')],
      incoming: [link('m1', 'we://response', 'msg')]
    })
    expect(out).toEqual(['m1'])
  })
})
