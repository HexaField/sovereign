import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createAuthoredStore, parseAd4mCreate } from './authored.js'

const dirs: string[] = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'authored-'))
  dirs.push(d)
  return path.join(d, 'ad4m-authored.json')
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const created = (extra: Record<string, unknown> = {}) =>
  JSON.stringify(
    { created: true, perspective_id: 'p1', class_name: 'TextBlock', base_uri: 'we://m1', ...extra },
    null,
    2
  )

describe('parseAd4mCreate', () => {
  it('reads the perspective, the new instance and the parent from an instance_create result', () => {
    const out = parseAd4mCreate(
      'mcp__ad4m__instance_create',
      JSON.stringify({ perspective_id: 'p1', parent: 'chan://1' }),
      created({ parent: 'chan://1', added_to_parent: true })
    )
    expect(out).toEqual({ perspective: 'p1', instance: 'we://m1', parent: 'chan://1' })
  })

  it('takes the parent from the input when the result has none, and reads a dynamic class tool (expression_address)', () => {
    const out = parseAd4mCreate(
      'mcp__ad4m__message_create',
      JSON.stringify({ perspective_id: 'p1', parent: 'chan://2' }),
      JSON.stringify({ created: true, perspective_id: 'p1', expression_address: 'we://m2', added_to_parent: false })
    )
    expect(out).toEqual({ perspective: 'p1', instance: 'we://m2', parent: 'chan://2' })
  })

  it('reads a result wrapped as content blocks', () => {
    const wrapped = JSON.stringify([{ type: 'text', text: created() }])
    expect(parseAd4mCreate('mcp__ad4m__instance_create', '{}', wrapped)?.instance).toBe('we://m1')
  })

  it('has no parent when the message hangs under none', () => {
    expect(parseAd4mCreate('mcp__ad4m__instance_create', '{}', created())).toEqual({
      perspective: 'p1',
      instance: 'we://m1'
    })
  })

  it('ignores other tools, a failed create and output that is not JSON', () => {
    expect(parseAd4mCreate('mcp__ad4m__instance_query', '{}', created())).toBeNull()
    expect(parseAd4mCreate('mcp__sovereign__instance_create', '{}', created())).toBeNull()
    expect(parseAd4mCreate('mcp__ad4m__instance_create', '{}', 'Error: nope')).toBeNull()
    expect(parseAd4mCreate('mcp__ad4m__instance_create', '{}', JSON.stringify({ created: false }))).toBeNull()
  })
})

describe('createAuthoredStore', () => {
  const NOW = Date.parse('2026-12-16T12:00:00Z')

  it('finds a record by its instance, and the newest in a parent first', () => {
    const store = createAuthoredStore({ file: tmp(), retainMs: 3_600_000, now: () => NOW })
    store.record({ threadId: 't1', perspective: 'p1', instance: 'm1', parent: 'chan', at: NOW - 5000 })
    store.record({ threadId: 't2', perspective: 'p1', instance: 'm2', parent: 'chan', at: NOW - 1000 })
    store.record({ threadId: 't3', perspective: 'p2', instance: 'm3', parent: 'chan', at: NOW })
    expect(store.byInstance('p1', 'm1')?.threadId).toBe('t1')
    expect(store.byInstance('p2', 'm1')).toBeUndefined()
    expect(store.inParent('p1', 'chan').map((r) => r.threadId)).toEqual(['t2', 't1'])
    expect(store.inParent('p1', 'elsewhere')).toEqual([])
  })

  it('forgets records older than the retention, on read and on write', () => {
    let now = NOW
    const store = createAuthoredStore({ file: tmp(), retainMs: 10_000, now: () => now })
    store.record({ threadId: 't1', perspective: 'p1', instance: 'm1', parent: 'chan', at: now })
    now += 9_000
    expect(store.byInstance('p1', 'm1')).toBeDefined()
    now += 2_000
    expect(store.byInstance('p1', 'm1')).toBeUndefined()
    expect(store.inParent('p1', 'chan')).toEqual([])
    store.record({ threadId: 't2', perspective: 'p1', instance: 'm2', parent: 'chan', at: now })
    expect(store.inParent('p1', 'chan').map((r) => r.instance)).toEqual(['m2'])
  })

  it('persists across a restart and survives a corrupt file', () => {
    const file = tmp()
    const a = createAuthoredStore({ file, retainMs: 3_600_000, now: () => NOW })
    a.record({ threadId: 't1', perspective: 'p1', instance: 'm1', parent: 'chan', at: NOW })
    const b = createAuthoredStore({ file, retainMs: 3_600_000, now: () => NOW })
    expect(b.byInstance('p1', 'm1')?.threadId).toBe('t1')
    fs.writeFileSync(file, '{not json')
    expect(createAuthoredStore({ file, retainMs: 3_600_000, now: () => NOW }).byInstance('p1', 'm1')).toBeUndefined()
  })

  it('bounds the number of records', () => {
    const store = createAuthoredStore({ file: tmp(), retainMs: 3_600_000, maxRecords: 3, now: () => NOW })
    for (let i = 0; i < 5; i++)
      store.record({ threadId: 't', perspective: 'p1', instance: `m${i}`, parent: 'chan', at: NOW + i })
    expect(store.inParent('p1', 'chan')).toHaveLength(3)
    expect(store.byInstance('p1', 'm0')).toBeUndefined()
    expect(store.byInstance('p1', 'm4')).toBeDefined()
  })

  it('reads the retention at each use, so a config change applies', () => {
    let retain = 10_000
    const store = createAuthoredStore({ file: tmp(), retainMs: () => retain, now: () => NOW })
    store.record({ threadId: 't1', perspective: 'p1', instance: 'm1', at: NOW - 5000 })
    expect(store.byInstance('p1', 'm1')).toBeDefined()
    retain = 1000
    expect(store.byInstance('p1', 'm1')).toBeUndefined()
  })
})
