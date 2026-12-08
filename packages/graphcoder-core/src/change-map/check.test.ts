import { describe, expect, it } from 'vitest'
import { parseChangeMapBody } from './body.js'
import { checkChangeMap } from './check.js'
import type { ChangeUnit } from './units.js'

const unit = (id: string): ChangeUnit => {
  const [path, chain] = id.split('#')
  return { id, kind: chain ? 'symbol' : 'file', path, status: chain ? 'changed' : 'file', test: false }
}

const UNITS = ['src/a.ts', 'src/a.ts#load', 'src/a.ts#mint', 'src/deep/b.ts#beta', 'docs/x.md'].map(unit)

/** Two shifts, group 1 with two bullets, group 2 with one */
const check = (block: string[] | null, units = UNITS) =>
  checkChangeMap(
    units,
    parseChangeMapBody(
      [
        '## Mental model shifts',
        '- one',
        '- two',
        '## Change map',
        '**1. A**',
        '- a',
        '- b',
        '**2. B**',
        '- c',
        ...(block ? ['<!-- change-map v1', ...block, '-->'] : [])
      ].join('\n')
    )
  )

describe('checkChangeMap', () => {
  it('passes when every unit is in one bullet: the symbol id beats the file, the file beats the folder', () => {
    const res = check(['s1: src/ docs/x.md', '1.1: src/', '1.2: src/a.ts docs/', '2.1: src/a.ts#mint'])
    expect(res.problems).toEqual([])
    expect(res.ok).toBe(true)
    expect(res.steps).toEqual({
      s1: ['src/a.ts', 'src/a.ts#load', 'src/a.ts#mint', 'src/deep/b.ts#beta', 'docs/x.md'],
      '1.1': ['src/deep/b.ts#beta'],
      '1.2': ['src/a.ts', 'src/a.ts#load', 'docs/x.md'],
      '2.1': ['src/a.ts#mint']
    })
  })

  it('lets a deeper folder beat a folder above it', () => {
    const res = check(['1.1: src/ docs/', '1.2: src/deep/', '2.1: src/a.ts'])
    expect(res.problems).toEqual([])
    expect(res.steps['1.2']).toEqual(['src/deep/b.ts#beta'])
  })

  it('does not need a shift key', () => {
    expect(check(['1.1: src/', '1.2: docs/x.md', '2.1: src/a.ts#mint']).ok).toBe(true)
  })

  it('rejects a unit that two bullets name with the same specificity', () => {
    const res = check(['1.1: src/ docs/', '1.2: src/a.ts#load', '2.1: src/a.ts#load'])
    expect(res.ok).toBe(false)
    expect(res.problems).toEqual([
      'Unit src/a.ts#load is in more than one change-map bullet (1.2, 2.1) by src/a.ts#load.'
    ])
  })

  it('accepts one bullet naming a unit twice', () => {
    expect(check(['1.1: src/ src/ docs/', '1.2: src/a.ts', '2.1: src/a.ts#mint']).ok).toBe(true)
  })

  it('names each uncovered unit; a shift covers nothing', () => {
    const res = check(['s1: docs/x.md', '1.1: src/a.ts#load', '1.2: src/a.ts#mint', '2.1: src/deep/'])
    expect(res.problems).toEqual([
      'Unit src/a.ts is in no change-map bullet.',
      'Unit docs/x.md is in no change-map bullet.'
    ])
  })

  it('names an entry that resolves to nothing: unit id, path or folder', () => {
    const res = check([
      's2: nope.ts',
      '1.1: src/ docs/ src/a.ts#gone',
      '1.2: src/a src/a.ts#mint',
      '2.1: lib/ src/a.ts'
    ])
    expect(res.problems).toEqual([
      'Entry nope.ts of s2 names no changed unit.',
      'Entry src/a.ts#gone of 1.1 names no changed unit.',
      'Entry src/a of 1.2 names no changed unit.',
      'Entry lib/ of 2.1 names no changed unit.'
    ])
  })

  it('names a bullet with no key or no entry', () => {
    const res = check(['1.1: src/ docs/', '2.1:'])
    expect(res.problems).toEqual([
      'Change-map bullet 1.2 has no entry in the block.',
      'Change-map bullet 2.1 has no entry in the block.'
    ])
  })

  it('names a key whose step does not exist', () => {
    const res = check(['s3: docs/', '1.1: src/ docs/', '1.2: src/a.ts', '2.1: src/a.ts#mint', '3.1: src/'])
    expect(res.problems).toEqual(['Key s3 names no step of the body.', 'Key 3.1 names no step of the body.'])
    expect(Object.keys(res.steps)).toEqual(['1.1', '1.2', '2.1'])
  })

  it('reports a body with no block, and no unit problems then', () => {
    expect(check(null)).toEqual({ ok: false, problems: ['The body has no change-map block.'], steps: {} })
  })

  it('reports a body with no steps and the errors of the block', () => {
    const res = checkChangeMap([], parseChangeMapBody('<!-- change-map v1\nwhat\n-->'))
    expect(res.ok).toBe(false)
    expect(res.problems).toEqual([
      'The body has no numbered groups with bullets under "Change map".',
      'The block line "what" is not `<key>: <entries>` with a key sN or G.B.'
    ])
  })
})
