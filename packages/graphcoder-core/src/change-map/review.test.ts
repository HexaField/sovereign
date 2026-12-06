import { describe, expect, it } from 'vitest'
import type { ChangeUnit } from '../contract.js'
import { changeMapReview } from './review.js'

const symbolUnit = (id: string, name: string): ChangeUnit => ({
  id,
  kind: 'symbol',
  path: id.split('#')[0],
  status: 'changed',
  test: false,
  name
})
const fileUnit = (path: string): ChangeUnit => ({ id: path, kind: 'file', path, status: 'file', test: false })

const mint = symbolUnit('core/src/grants.ts#Grants.mint', 'mint')
const revoke = symbolUnit('core/src/grants.ts#Grants.revoke', 'revoke')
const save = symbolUnit('core/src/db/store.ts#save', 'save')
const manifest = fileUnit('Cargo.toml')
const units = [manifest, save, mint, revoke]

const body = (shift: string, first: string, second: string, block = '') => `## Mental model shifts
- ${shift}

## Change map
**1. Grants**
- ${first}
- ${second}

${block}`

const flat = (review: ReturnType<typeof changeMapReview>) =>
  [...review.shifts, ...review.groups.flatMap((g) => g.steps)].map((s) => [s.key, s.units])

describe('changeMapReview with a change-map block', () => {
  const block = (lines: string) => `<!-- change-map v1\n${lines}\n-->`

  it('takes each step its units from the block, not from the text', () => {
    const review = changeMapReview(
      units,
      body(
        'Grants expire.',
        'Mint with `save`.',
        'Storage.',
        block(`s1: core/src/grants.ts\n1.1: ${mint.id} ${revoke.id} Cargo.toml\n1.2: core/src/db/`)
      )
    )
    expect(review.bound).toBe(true)
    expect(review.problems).toEqual([])
    expect(flat(review)).toEqual([
      ['s1', [mint.id, revoke.id]],
      ['1.1', [manifest.id, mint.id, revoke.id]],
      ['1.2', [save.id]]
    ])
    expect(review.groups[0].title).toBe('Grants')
    expect(review.groups[0].steps[0].text).toBe('Mint with `save`.')
  })

  it('reports what the check finds', () => {
    const review = changeMapReview(units, body('Shift.', 'One `save`.', 'Two.', block(`1.1: ${mint.id}`)))
    expect(review.bound).toBe(true)
    expect(review.problems).toContain('Change-map bullet 1.2 has no entry in the block.')
    expect(flat(review)).toEqual([
      ['s1', []],
      ['1.1', [mint.id]],
      ['1.2', []]
    ])
  })

  it('counts a block that is not closed as a block with a problem, and matches no text', () => {
    const review = changeMapReview(units, body('Shift.', 'One `save`.', 'Two.', '<!-- change-map v1\n1.1: x'))
    expect(review.bound).toBe(true)
    expect(review.problems).toContain('The change-map block is not closed with `-->`.')
    expect(flat(review).every(([, u]) => u.length === 0)).toBe(true)
  })
})

describe('changeMapReview without a block', () => {
  const unitsOf = (text: string) => changeMapReview(units, body(text, 'x', 'y')).shifts[0].units

  it('has no problems and is not bound', () => {
    const review = changeMapReview(units, body('Plain text.', 'x', 'y'))
    expect([review.bound, review.problems]).toEqual([false, []])
    expect(flat(review).every(([, u]) => u.length === 0)).toBe(true)
  })

  it('matches the symbol names its code spans hold, qualified forms included', () => {
    expect(unitsOf('Call `mint(id)` then `revoke`.')).toEqual([mint.id, revoke.id])
    expect(unitsOf('Now `Grants.mint` expires.')).toEqual([mint.id])
    expect(unitsOf('mint outside a code span, and `let new` inside one')).toEqual([])
  })

  it('takes just the files and folders a step names, over any name in it', () => {
    expect(unitsOf('`grants.ts` gains what `save` had.')).toEqual([mint.id, revoke.id])
    expect(unitsOf('Everything in `db/`.')).toEqual([save.id])
    expect(unitsOf('Everything in `core/src/*`.')).toEqual([save.id, mint.id, revoke.id])
    expect(unitsOf('Bump `Cargo.toml`.')).toEqual([manifest.id])
  })

  it('takes a symbol named by its unit id', () => {
    expect(unitsOf(`See \`${revoke.id}\`.`)).toEqual([revoke.id])
  })

  it('matches group bullets too, keyed G.B', () => {
    expect(flat(changeMapReview(units, body('s', 'Add `mint`.', 'Add `save`.'))).slice(1)).toEqual([
      ['1.1', [mint.id]],
      ['1.2', [save.id]]
    ])
  })
})
