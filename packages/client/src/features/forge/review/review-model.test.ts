import { describe, expect, it } from 'vitest'
import {
  bindingStatus,
  graphNotice,
  CARD_TABS,
  hasReviewTabs,
  isReviewTab,
  loadCardExpanded,
  saveCardExpanded,
  newerHeadNote,
  hunkHits,
  parsePatch,
  patchOf,
  reviewSections,
  sectionOf,
  shownTab,
  statusCounts,
  stepBlocks,
  stepFiles,
  stepHunks,
  symbolSpan,
  visibleGraph
} from './review-model.js'
import { body, review, storePatch, structure, symbols, units, utilPatch } from './review-fixture.js'

const ids = (list: Array<{ id: string }>) => list.map((s) => s.id)
const hunkStarts = (list: Array<{ newStart: number }>) => list.map((h) => h.newStart)

describe('card tabs', () => {
  it('gives every change Overview, Review and Graph diff; other nodes show only the Overview', () => {
    expect(hasReviewTabs({ kind: 'change' })).toBe(true)
    for (const kind of ['issue', 'task', 'plan', 'branch']) expect(hasReviewTabs({ kind })).toBe(false)
    expect(CARD_TABS.map((t) => t.label)).toEqual(['Overview', 'Review', 'Graph diff'])
    expect(shownTab({ kind: 'issue' }, 'graph')).toBe('overview')
    expect(shownTab({ kind: 'change' }, 'graph')).toBe('graph')
    // A tab stored before the Details tab went away shows the Overview.
    expect(shownTab({ kind: 'change' }, 'details' as never)).toBe('overview')
    expect(isReviewTab('graph') && isReviewTab('review')).toBe(true)
    expect(isReviewTab('overview')).toBe(false)
  })

  it('keeps the card size apart from the tab: collapsed by default, stored on its own', () => {
    const stored = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k: string) => stored.get(k) ?? null,
        setItem: (k: string, v: string) => void stored.set(k, v)
      },
      writable: true,
      configurable: true
    })
    expect(loadCardExpanded()).toBe(false)
    saveCardExpanded(true)
    expect(loadCardExpanded()).toBe(true)
    expect(stored.get('sovereign:forge:card-tab')).toBeUndefined()
    saveCardExpanded(false)
    expect(loadCardExpanded()).toBe(false)
  })
})

describe('newer head note', () => {
  const at = (state: string, head: string, error?: string) => ({ state, head, error })
  it('is empty while the graph shown is the node’s own, or there is no node', () => {
    expect(newerHeadNote(at('ready', 'aaaaaaaa11'), 'aaaaaaaa11')).toBe('')
    expect(newerHeadNote(at('computing', 'aaaaaaaa11'), 'aaaaaaaa11')).toBe('')
    expect(newerHeadNote(undefined, 'aaaaaaaa11')).toBe('')
  })
  it('names both shas while a newer head computes or loads, and the error when it failed', () => {
    expect(newerHeadNote(at('computing', 'bbbbbbbb22'), 'aaaaaaaa11')).toBe(
      'A newer head bbbbbbbb is being computed. Showing aaaaaaaa until it is ready.'
    )
    expect(newerHeadNote(at('ready', 'bbbbbbbb22'), 'aaaaaaaa11')).toContain('bbbbbbbb')
    expect(newerHeadNote(at('failed', 'bbbbbbbb22', 'no checkout'), 'aaaaaaaa11')).toBe(
      'Could not compute the graph of the newer head bbbbbbbb: no checkout. Showing aaaaaaaa.'
    )
  })
})

describe('graph notice', () => {
  it('says why there is no graph yet, and nothing once there is one or while it loads', () => {
    expect(graphNotice(undefined, undefined)).toMatch(/only for an open pull request/)
    expect(graphNotice({ state: 'computing' }, undefined)).toMatch(/^Computing the graph/)
    expect(graphNotice({ state: 'failed', error: 'no commit' }, undefined)).toBe(
      'Could not compute the graph: no commit'
    )
    expect(graphNotice({ state: 'ready' }, undefined)).toBe('')
    expect(graphNotice({ state: 'ready' }, { state: 'computing' })).toMatch(/^Computing the graph/)
    expect(graphNotice({ state: 'ready' }, { state: 'none' })).toMatch(/^Computing the graph/)
    expect(graphNotice({ state: 'ready' }, { state: 'failed', error: 'gone' })).toBe(
      'Could not compute the graph: gone'
    )
    expect(graphNotice({ state: 'ready' }, { state: 'ready' })).toBe('')
  })
})

describe('description sections', () => {
  it('takes What, Why and How and leaves other sections out', () => {
    expect(reviewSections(body)).toEqual([
      { title: 'What', text: 'Saving reports success.' },
      { title: 'Why', text: 'Callers could not tell.' },
      { title: 'How', text: '- `save` returns the result' }
    ])
  })

  it('keeps deeper headings, and ignores headings in code fences', () => {
    const text = '# what\n### Part\n```\n# not a heading\n```\nend\n# Why\nbecause'
    expect(sectionOf(text, 'What')).toBe('### Part\n```\n# not a heading\n```\nend')
    expect(sectionOf('```\n## What\n```', 'What')).toBeNull()
    expect(sectionOf('## Whatever\nx', 'What')).toBeNull()
  })

  it('shows a body without those headings whole, and nothing for an empty one', () => {
    expect(reviewSections('\nJust a fix.\n')).toEqual([{ title: 'Description', text: 'Just a fix.' }])
    expect(reviewSections('  \n ')).toEqual([])
  })
})

describe('steps', () => {
  it('lists shifts, then groups with their bullets; a group covers its bullets', () => {
    const blocks = stepBlocks(review, [])
    expect(blocks.map((b) => [b.heading, ids(b.steps)])).toEqual([
      ['Mental model shifts', ['s0']],
      ['Change map', ['g0', 'g0.0', 'g0.1', 'g0.2']]
    ])
    expect(blocks[1].steps[0]).toMatchObject({ level: 'group', text: 'Store' })
    expect(blocks[1].steps[0].units).toEqual(['src/store.ts#Store.load', 'src/store.ts', 'src/util/text.ts#trim'])
    expect(stepBlocks({ ...review, shifts: [] }, []).map((b) => b.heading)).toEqual(['Change map'])
  })

  it('ends with the units that no shift or bullet holds, in the order of the change', () => {
    const readme = { id: 'README.md', kind: 'file', path: 'README.md', status: 'file', test: false } as const
    const [last] = stepBlocks(review, [readme, ...units]).slice(-1)
    expect(last).toEqual({
      heading: 'Other changes',
      steps: [{ id: 'other', level: 'other', text: 'Not in any step', units: ['README.md', 'src/store.test.ts#saves'] }]
    })
  })

  it('counts a unit that only a shift holds as covered', () => {
    const shiftOnly = units.filter((u) => u.id === 'src/store.ts#Store.save')
    expect(stepBlocks({ ...review, groups: [] }, shiftOnly).map((b) => b.heading)).toEqual(['Mental model shifts'])
  })

  it('has no other changes when the steps hold every unit', () => {
    const covered = units.filter((u) => !u.test)
    expect(stepBlocks(review, covered).map((b) => b.heading)).toEqual(['Mental model shifts', 'Change map'])
  })

  it('holds every unit, test code too, when there is no change map', () => {
    const [other, ...rest] = stepBlocks(null, units)
    expect(rest).toEqual([])
    expect(other.heading).toBe('Other changes')
    expect(other.steps[0].units).toEqual(units.map((u) => u.id))
  })

  it('says how the steps are bound to the code', () => {
    expect(bindingStatus(review)).toEqual({ tone: 'ok', text: 'Bound to the code', problems: [] })
    expect(bindingStatus({ ...review, problems: ['a is in no step'] })).toEqual({
      tone: 'bad',
      text: 'The change map does not match the code',
      problems: ['a is in no step']
    })
    expect(bindingStatus({ ...review, bound: false }).text).toBe('Matched from the text (no change-map block)')
  })
})

describe('visible graph', () => {
  const { graph } = structure

  it('draws changed symbols, link ends and holders, without test code', () => {
    const v = visibleGraph(graph, { tests: false, units: null })
    expect(ids(v.symbols)).toEqual(['Store', 'save', 'load', 'trim', 'clean'])
    // The test's call goes with the test; the link of a member to its holder is the nesting itself.
    expect(v.edges.map((e) => `${e.source}>${e.target}`)).toEqual(['save>clean', 'save>trim'])
    expect(ids(visibleGraph(graph, { tests: true, units: null }).symbols)).toContain('saves')
  })

  it('draws only a step’s symbols, their holders and the links between drawn symbols', () => {
    const v = visibleGraph(graph, { tests: false, units: new Set(['src/store.ts#Store.save']) })
    expect(ids(v.symbols)).toEqual(['Store', 'save'])
    expect(v.edges).toEqual([])
    const two = visibleGraph(graph, {
      tests: false,
      units: new Set(['src/store.ts#Store.save', 'src/util/text.ts#trim'])
    })
    expect(two.edges.map((e) => e.status)).toEqual(['removed'])
  })

  it('shows the test symbols a step names while tests are hidden', () => {
    const v = visibleGraph(graph, { tests: false, units: new Set(['src/store.test.ts#saves']) })
    expect(ids(v.symbols)).toEqual(['saves'])
  })

  it('counts symbols per status', () => {
    expect(statusCounts(graph, false)).toMatchObject({ added: 1, changed: 1, removed: 1, unchanged: 1 })
    expect(statusCounts(graph, true).added).toBe(2)
  })
})

describe('diff hunks', () => {
  const store = parsePatch(storePatch)

  it('reads a file’s patch without a phantom last line', () => {
    expect(store.status).toBe('changed')
    expect(hunkStarts(store.hunks)).toEqual([1, 11, 19])
    expect(store.hunks[2].lines).toHaveLength(5)
  })

  it('reads added, deleted, renamed and binary files', () => {
    expect(
      parsePatch('diff --git a/a b/a\nnew file mode 100644\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+x\n').status
    ).toBe('added')
    expect(
      parsePatch('diff --git a/a b/a\ndeleted file mode 100644\n--- a/a\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n').status
    ).toBe('removed')
    const renamed = parsePatch('diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\n')
    expect(renamed).toMatchObject({ status: 'moved', renamedFrom: 'a', hunks: [] })
    expect(parsePatch('diff --git a/p b/p\nBinary files a/p and b/p differ\n').binary).toBe(true)
  })

  it('finds a symbol’s hunks on the side its lines are of', () => {
    const save = symbols.find((s) => s.id === 'save')!
    expect(hunkStarts(store.hunks.filter((h) => hunkHits(h, symbolSpan(save))))).toEqual([11])
    const trim = parsePatch(utilPatch).hunks[0]
    expect(hunkHits(trim, symbolSpan(symbols.find((s) => s.id === 'trim')!))).toBe(true)
    expect(hunkHits(trim, { line: 9, endLine: 12, side: 'new' })).toBe(false)
  })

  it('takes a step’s hunks: its symbols’ lines, and for a file unit the changes outside every symbol', () => {
    const pick = (...stepUnits: string[]) => hunkStarts(stepHunks(store.hunks, stepFiles(units, new Set(stepUnits))[0]))
    expect(pick('src/store.ts#Store.load')).toEqual([19])
    // `save` is a changed symbol, so its hunk is not part of the file's own lines.
    expect(
      hunkStarts(
        stepHunks(store.hunks, {
          ...stepFiles(units, new Set(['src/store.ts']))[0],
          symbols: [
            { line: 11, endLine: 14, side: 'new' },
            { line: 20, endLine: 24, side: 'new' }
          ]
        })
      )
    ).toEqual([1])
    expect(pick('src/store.ts', 'src/store.ts#Store.save')).toContain(1)
  })

  it('does not count a removed symbol’s lines as the file’s own', () => {
    const hunks = parsePatch(utilPatch).hunks
    const [file] = stepFiles(
      [...units, { id: 'src/util/text.ts', kind: 'file', path: 'src/util/text.ts', status: 'file', test: false }],
      new Set(['src/util/text.ts'])
    )
    expect(stepHunks(hunks, file)).toEqual([])
  })

  it('shows the whole file for a symbol unit without lines', () => {
    const bare = [{ id: 'a#x', kind: 'symbol' as const, path: 'a', status: 'changed' as const, test: false }]
    expect(stepHunks(store.hunks, stepFiles(bare, new Set(['a#x']))[0])).toHaveLength(3)
  })

  it('finds a file’s patch, also by the path it had before a rename', () => {
    const moved = 'diff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n'
    const files = { 'new.ts': moved, 'big.ts': null }
    expect(patchOf(files, 'new.ts')).toBe(moved)
    expect(patchOf(files, 'old.ts')).toBe(moved)
    expect(patchOf(files, 'big.ts')).toBeNull()
    expect(patchOf(files, 'other.ts')).toBeUndefined()
  })
})
