import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  goalSection,
  isPlanPath,
  planMakesStream,
  planRefs,
  planStatus,
  planTextFromDirs,
  planTitle,
  scanPlans
} from './plans.js'

describe('plan parsing', () => {
  it('takes the title from the first heading, else the file name', () => {
    expect(planTitle('intro\n\n## Sprocket rework\n\n# Later', 'x')).toBe('Sprocket rework')
    expect(planTitle('no headings', 'fallback')).toBe('fallback')
  })

  it('does not take a section heading (What, Why, How, Goal) for the title', () => {
    expect(planTitle('### What\n\nText.\n\n### Why', 'we-04-maven')).toBe('we-04-maven')
    expect(planTitle('## What\n\n# Real title\n', 'x')).toBe('Real title')
    expect(planTitle("# What's next\n", 'x')).toBe("What's next")
  })

  it('reads Status: lines in their usual shapes', () => {
    expect(planStatus('# P\n\nStatus: done')).toBe('done')
    expect(planStatus('*Plan, 2026-10-01. Status: shipped in v2.*')).toBe('done')
    expect(planStatus('**Status:** in progress')).toBe('in_progress')
    expect(planStatus('Status: plan, nothing built.')).toBe('planned')
    expect(planStatus('# No status')).toBe('planned')
  })

  it('links full URLs and owner/repo#N always', () => {
    const refs = planRefs('See https://github.com/acme-labs/widget/pull/12 and acme-labs/gadget#7 and #3.')
    expect(refs).toEqual([
      { host: 'github.com', repo: 'acme-labs/widget', number: 12, kind: 'change' },
      { host: 'github.com', repo: 'acme-labs/gadget', number: 7 }
    ])
  })

  it('links a bare #N only when the file names exactly one repo', () => {
    expect(planRefs('Fix #104 and #105 in acme-labs/widget.', ['acme-labs/widget'])).toEqual([
      { host: 'github.com', repo: 'acme-labs/widget', number: 104 },
      { host: 'github.com', repo: 'acme-labs/widget', number: 105 }
    ])
    // Two repos named: bare numbers are ambiguous.
    const two = planRefs('acme-labs/widget and acme-labs/gadget; then #104.', ['acme-labs/widget', 'acme-labs/gadget'])
    expect(two).toEqual([])
    // An item reference names that item, not the file's repo.
    expect(planRefs('Covers #150 and acme-labs/gadget#9.', ['acme-labs/widget', 'acme-labs/gadget'])).toEqual([
      { host: 'github.com', repo: 'acme-labs/gadget', number: 9 }
    ])
    // No repo named at all.
    expect(planRefs('Then #104.', ['acme-labs/widget'])).toEqual([])
    // A Repo: line decides.
    expect(
      planRefs('Repo: acme-labs/gadget\n\nalso acme-labs/widget#1, then #109', ['acme-labs/widget', 'acme-labs/gadget'])
    ).toContainEqual({
      host: 'github.com',
      repo: 'acme-labs/gadget',
      number: 109
    })
  })

  it('a bare #N below 100 is a section or list number, not an item', () => {
    const text = 'acme-labs/widget\n\nLegal name (see #7). Use the numbers from #1. AR-02 #6. Then #1392.'
    expect(planRefs(text, ['acme-labs/widget'])).toEqual([
      { host: 'github.com', repo: 'acme-labs/widget', number: 1392 }
    ])
    // A qualified reference keeps any number
    expect(planRefs('acme-labs/widget#7', ['acme-labs/widget'])).toEqual([
      { host: 'github.com', repo: 'acme-labs/widget', number: 7 }
    ])
  })

  it('a repo name right before #N, or a comma list of them, picks that repo: "WE #293, #302", "gadget #120"', () => {
    const text = 'acme-labs/widget\n\n| WE #293, #302 | billing |\n\ngadget #120 and #1400.'
    expect(planRefs(text, ['acme-labs/widget', 'coasys/we', 'acme-labs/gadget'])).toEqual([
      { host: 'github.com', repo: 'coasys/we', number: 293 },
      { host: 'github.com', repo: 'coasys/we', number: 302 },
      { host: 'github.com', repo: 'acme-labs/gadget', number: 120 },
      { host: 'github.com', repo: 'acme-labs/widget', number: 1400 }
    ])
  })

  it('ignores #N inside fenced code and anchors in URLs', () => {
    const text = 'acme-labs/widget\n\n```\nwidget#1 #2\n```\n\nhttps://example.org/page#3'
    expect(planRefs(text, ['acme-labs/widget'])).toEqual([])
  })

  it('ignores heading anchors in links (a table of contents), keeps (#N) in prose', () => {
    const text =
      'acme-labs/widget\n\n1. [Pricing](#1-pricing-decisions)\n2. [Site](#12-documentation-site)\n\nFixed in (#140).'
    expect(planRefs(text, ['acme-labs/widget'])).toEqual([
      { host: 'github.com', repo: 'acme-labs/widget', number: 140 }
    ])
  })
})

describe('scanPlans', () => {
  let tmp: string
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-plans-'))
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  it('makes one plan per markdown file, nested dirs included, a file under two dirs once', () => {
    fs.mkdirSync(path.join(tmp, 'plans', 'sub'), { recursive: true })
    fs.writeFileSync(path.join(tmp, 'plans', 'a.md'), '# Alpha\n\nStatus: done\n\nacme-labs/widget#1')
    fs.writeFileSync(path.join(tmp, 'plans', 'sub', 'b.md'), '# Beta\n\nCovers #8.')
    fs.writeFileSync(path.join(tmp, 'plans', 'notes.txt'), 'not a plan')
    const dirs = [
      { dir: path.join(tmp, 'plans'), project: 'acme/widget', repo: 'acme-labs/widget' },
      { dir: path.join(tmp, 'plans', 'sub'), project: 'acme/other' }
    ]
    const plans = scanPlans(dirs, ['acme-labs/widget', 'acme-labs/gadget']).sort((x, y) => x.id.localeCompare(y.id))
    expect(plans.map((p) => p.id)).toEqual(['plan:acme/widget/a.md', 'plan:acme/widget/sub/b.md'])
    expect(plans[0]).toMatchObject({ title: 'Alpha', status: 'done', refs: [{ repo: 'acme-labs/widget', number: 1 }] })
    // b.md names no repo: its bare #8 does not link.
    expect(plans[1].refs).toEqual([])
    expect(isPlanPath(dirs, path.join(tmp, 'plans', 'sub', 'b.md'))).toBe(true)
    expect(isPlanPath(dirs, path.join(tmp, 'plans', 'notes.txt'))).toBe(false)
    expect(isPlanPath(dirs, path.join(tmp, 'elsewhere.md'))).toBe(false)
  })
})

describe('planMakesStream', () => {
  const ref = { host: 'github.com', repo: 'acme-labs/widget', number: 3 }
  it('needs a named forge item and a plan that is not done', () => {
    expect(planMakesStream({ refs: [ref], status: 'planned' })).toBe(true)
    expect(planMakesStream({ refs: [ref], status: 'in_progress' })).toBe(true)
    expect(planMakesStream({ refs: [], status: 'in_progress' })).toBe(false)
    expect(planMakesStream({ refs: [ref], status: 'done' })).toBe(false)
    expect(
      planMakesStream({
        refs: planRefs('Status: shipped. See #3 in acme-labs/widget', ['acme-labs/widget']),
        status: planStatus('Status: shipped')
      })
    ).toBe(false)
  })
})

describe('goalSection', () => {
  it('reads another named section: ### What of a plan body', () => {
    expect(goalSection('### What\n\nBuild it.\n\n### Why\n\nx', 'what')).toBe('Build it.')
    expect(goalSection('## Goal\n\nA.', 'what')).toBeUndefined()
  })

  it('returns the text under the first ## Goal heading', () => {
    const text = '# Plan\n\nStatus: building\n\n## Goal\n\nShip the sprocket.\nKeep it small.\n\n## Scope\n\nOther.'
    expect(goalSection(text)).toBe('Ship the sprocket.\nKeep it small.')
  })

  it('returns nothing for a plan without a Goal section', () => {
    expect(goalSection('# Plan\n\n## Scope\n\nText.')).toBeUndefined()
    expect(goalSection('# Plan\n\n## Goals and more\n\nText.')).toBeUndefined()
  })

  it('returns nothing for an empty Goal section', () => {
    expect(goalSection('## Goal\n\n## Next\n\nText.')).toBeUndefined()
  })

  it('keeps a deeper heading inside the section and ends at the next ## heading', () => {
    const text = '## Goal\n\nFirst.\n\n### Detail\n\nMore.\n\n## After\n\nNo.'
    expect(goalSection(text)).toBe('First.\n\n### Detail\n\nMore.')
  })

  it('ends at a heading of a higher level, and runs to the end of the file otherwise', () => {
    expect(goalSection('## Goal\n\nA.\n\n# Top\n\nB.')).toBe('A.')
    expect(goalSection('## Goal\n\nA.\n\n### Deep\n\nB.')).toBe('A.\n\n### Deep\n\nB.')
  })

  it('uses the first Goal heading only, and ignores headings inside code fences', () => {
    expect(goalSection('## Goal\n\nOne.\n\n## Goal\n\nTwo.')).toBe('One.')
    expect(goalSection('## Goal\n\n```\n## Not a heading\n```\n\nStill goal.')).toBe(
      '```\n## Not a heading\n```\n\nStill goal.'
    )
    expect(goalSection('```\n## Goal\nfake\n```\n')).toBeUndefined()
  })
})

describe('planTextFromDirs', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-text-'))
    fs.mkdirSync(path.join(dir, 'sub'))
    fs.writeFileSync(path.join(dir, 'sub', 'a.md'), '## Goal\n\nOne.')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('reads the file a plan key names, fresh on each call', () => {
    const read = planTextFromDirs([{ dir, project: 'org/proj' }])
    expect(read('plan:org/proj/sub/a.md')?.text).toBe('## Goal\n\nOne.')
    fs.writeFileSync(path.join(dir, 'sub', 'a.md'), '## Goal\n\nTwo.')
    expect(read('plan:org/proj/sub/a.md')?.text).toBe('## Goal\n\nTwo.')
  })

  it('returns nothing for an unknown project, a missing file, a bad key or a path outside the dir', () => {
    const read = planTextFromDirs([{ dir, project: 'org/proj' }])
    expect(read('plan:other/proj/sub/a.md')).toBeUndefined()
    expect(read('plan:org/proj/sub/none.md')).toBeUndefined()
    expect(read('org/proj/sub/a.md')).toBeUndefined()
    expect(read('plan:org/proj/../../etc/passwd')).toBeUndefined()
  })
})
