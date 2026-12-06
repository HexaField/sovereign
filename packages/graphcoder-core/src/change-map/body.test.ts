import { describe, expect, it } from 'vitest'
import { parseChangeMapBody } from './body.js'

const BODY = [
  '### What',
  '- not a step',
  '',
  '#### Mental model shifts',
  '',
  '- Before: a. Now: `get()` gives',
  '  `null`.',
  '- Before: b. Now: c.',
  '',
  '#### Change map',
  '',
  'One idea.',
  '',
  '**1. Model (≈ +1 / −2)**',
  '- `core/src/model.ts`: reads.',
  '- second bullet',
  '',
  '**2. Nothing under this title**',
  '',
  '#### 3. Executor',
  '* `agent.rs`',
  '1. **Docs**',
  '- guide',
  '',
  '#### Interfaces',
  '- not a step either',
  '',
  '<!-- change-map v1',
  's1: core/src/model.ts#Model.get',
  '1.1: core/src/model.ts',
  '1.2:   a.ts   src/',
  '-->',
  '',
  '## Summary by CodeRabbit',
  '- a bot bullet'
].join('\r\n')

describe('parseChangeMapBody', () => {
  it('reads the shifts, the groups with bullets and the code spans', () => {
    const { shifts, groups } = parseChangeMapBody(BODY)
    expect(shifts).toEqual([
      { text: 'Before: a. Now: `get()` gives `null`.', code: ['get()', 'null'] },
      { text: 'Before: b. Now: c.', code: [] }
    ])
    expect(groups.map((g) => [g.title, g.items.map((i) => i.text)])).toEqual([
      ['Model (≈ +1 / −2)', ['`core/src/model.ts`: reads.', 'second bullet']],
      ['Executor', ['`agent.rs`']],
      ['Docs', ['guide']]
    ])
  })

  it('reads the block, with text after it', () => {
    const { binding, bindingErrors } = parseChangeMapBody(BODY)
    expect(bindingErrors).toEqual([])
    expect([...binding!]).toEqual([
      ['s1', ['core/src/model.ts#Model.get']],
      ['1.1', ['core/src/model.ts']],
      ['1.2', ['a.ts', 'src/']]
    ])
  })

  it('reads the bold section headers', () => {
    const body = parseChangeMapBody('**Mental model shifts**\n- a\n**Change map**\n**1. One**\n- b')
    expect(body.shifts.map((s) => s.text)).toEqual(['a'])
    expect(body.groups).toEqual([{ title: 'One', items: [{ text: 'b', code: [] }] }])
  })

  it('has no block, shifts or groups for a plain body', () => {
    expect(parseChangeMapBody('Fixes a typo.')).toEqual({ shifts: [], groups: [], binding: null, bindingErrors: [] })
  })

  it('ignores a block or a bullet quoted in a fence, a sentence or another comment', () => {
    const body = parseChangeMapBody(
      [
        '#### Mental model shifts',
        '- reads the `<!-- change-map v1 ... -->` block',
        '<!--',
        '- a template hint',
        '-->',
        '```',
        '<!-- change-map v1',
        '1.1: example.ts',
        '-->',
        '```'
      ].join('\n')
    )
    expect(body.shifts.map((s) => s.text)).toEqual(['reads the `<!-- change-map v1 ... -->` block'])
    expect(body.binding).toBeNull()
    expect(body.bindingErrors).toEqual([])
  })

  it('reports a bad line, a repeated key, a second block and an unclosed block', () => {
    const bad = parseChangeMapBody('<!-- change-map v1\n1.1: a\nfoo bar\n1.1: b\n-->\n<!-- change-map v1\n1.2: c\n-->')
    expect(bad.bindingErrors).toHaveLength(3)
    expect(bad.bindingErrors.join(' ')).toMatch(/2 change-map blocks.*"foo bar".*1\.1 is in the block twice/s)
    expect(bad.binding!.get('1.1')).toEqual(['a'])
    const open = parseChangeMapBody('<!-- change-map v1\n1.1: a')
    expect(open.binding).toBeNull()
    expect(open.bindingErrors).toEqual(['The change-map block is not closed with `-->`.'])
  })
})
