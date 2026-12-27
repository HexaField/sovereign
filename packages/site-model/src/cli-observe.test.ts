import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from './cli.js'
import { RegisterError } from './register.js'
import { writeRoomSite, Y_UP_METRES } from './testing/synthetic-site.js'

function setup(): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-model-observe-'))
  writeRoomSite(dir, Y_UP_METRES, {
    manifest: {
      sources: [
        { tag: 'tape', meaning: 'tape' },
        { tag: 'shot', meaning: 'photo' }
      ],
      photoSources: ['shot']
    }
  })
  writeFileSync(join(dir, 'ledger.json'), '[]\n')
  return dir
}

const base = {
  item: 'wall-a',
  field: 'position',
  value: [1, 2, 0],
  source: 'tape',
  sigma: 0.01,
  photo: null,
  by: 'script',
  date: '2026-01-02',
  method: 'import'
}

function observe(dir: string, rec: object): { code: number; out: any } {
  const file = join(dir, 'obs.json')
  writeFileSync(file, JSON.stringify(rec))
  const out: string[] = []
  const code = run(['observe', 'add', '--site', dir, '--file', file], (s) => out.push(s))
  return { code, out: JSON.parse(out.join('')) }
}

describe('observe commands', () => {
  it('add appends and prints the state: accepted, supporting, replaced, conflict', () => {
    const dir = setup()
    expect(observe(dir, base).out.state).toBe('accepted')
    expect(observe(dir, { ...base, value: [1.01, 2, 0] }).out.state).toBe('supporting')
    const c = observe(dir, { ...base, value: [4, 2, 0], source: 'shot', sigma: 0.1 })
    expect(c.code).toBe(0)
    expect(c.out.state).toBe('conflict')
    expect(c.out.record.id).toBe('2026-01-02-3')
    expect(JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'))).toHaveLength(3)
    expect(observe(dir, { ...base, value: [9, 2, 0] }).out.state).toBe('replaced')
  })

  it('list prints the records and the accepted values; --conflicts prints only the open conflicts', () => {
    const dir = setup()
    observe(dir, base)
    observe(dir, { ...base, value: [4, 2, 0], source: 'shot', sigma: 0.1 })
    const all: string[] = []
    expect(run(['observe', 'list', '--site', dir], (s) => all.push(s))).toBe(0)
    const listed = JSON.parse(all.join(''))
    expect(listed.observations).toHaveLength(2)
    expect(listed.accepted[0]).toMatchObject({ item: 'wall-a', field: 'position', value: [1, 2, 0] })
    const only: string[] = []
    run(['observe', 'list', '--site', dir, '--conflicts'], (s) => only.push(s))
    const conflicts = JSON.parse(only.join(''))
    expect(conflicts.conflicts).toHaveLength(1)
    expect(conflicts.conflicts[0].observed.source).toBe('shot')
    expect(conflicts.observations).toBeUndefined()
  })

  it('throws for bad input (the program turns this into exit 1)', () => {
    const dir = setup()
    expect(() => run(['observe', 'add', '--site', dir], () => {})).toThrow(RegisterError)
    expect(() => run(['observe', 'frobnicate', '--site', dir], () => {})).toThrow(RegisterError)
    expect(() => observe(dir, { ...base, source: 'laser' })).toThrow(/laser/)
    expect(JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'))).toEqual([])
  })
})
