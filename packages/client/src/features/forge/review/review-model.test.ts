import { describe, expect, it } from 'vitest'
import type { ChangeUnit } from '@sovereign/graphcoder-core/contract'
import {
  bindingStatus,
  graphNotice,
  CARD_TABS,
  hasReviewTabs,
  isReviewTab,
  loadCardExpanded,
  saveCardExpanded,
  newerHeadNote,
  clipHunk,
  hasOwnDiff,
  hintPlace,
  symbolDiff,
  scopeOf,
  symbolFiles,
  parsePatch,
  patchOf,
  reviewSections,
  sectionOf,
  shownTab,
  statusCounts,
  stepBlocks,
  stepFiles,
  stepHunks,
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

  const shownLines = (hunks: Array<{ lines: Array<{ type: string; content: string }> }>) =>
    hunks.flatMap((h) => h.lines.map((l) => `${l.type[0]}${l.content}`))
  const symbolHunks = (hunks: ReturnType<typeof parsePatch>['hunks'], s: Parameters<typeof symbolFiles>[0]) =>
    stepHunks(hunks, symbolFiles(s)[0])

  it('finds a symbol’s hunks on the side its lines are of', () => {
    const save = symbols.find((s) => s.id === 'save')!
    expect(hunkStarts(symbolHunks(store.hunks, save))).toEqual([11])
    const trim = parsePatch(utilPatch).hunks
    expect(symbolHunks(trim, symbols.find((s) => s.id === 'trim')!)).toHaveLength(1)
    expect(clipHunk(trim[0], [{ head: { line: 9, endLine: 12 }, base: null }])).toBeNull()
  })

  it('cuts a hunk to a symbol’s own lines', () => {
    // A hunk that runs past `save` (lines 11–13) on both ends: the lines before and after it go.
    const wide = parsePatch(
      'diff --git a/s b/s\n--- a/s\n+++ b/s\n@@ -8,7 +8,7 @@\n before\n-old\n+new\n   save(key) {\n-    this.put(key)\n+    return this.put(key)\n   }\n after\n'
    ).hunks[0]
    // No base range known: a removed line goes with the next new line.
    const cut = clipHunk(wide, [{ head: { line: 10, endLine: 12 } }])!
    expect(shownLines([cut])).toEqual(['c  save(key) {', 'd    this.put(key)', 'a    return this.put(key)', 'c  }'])
    expect(cut).toMatchObject({ oldStart: 10, oldCount: 3, newStart: 10, newCount: 3 })
    expect(cut.header).toBe('')
    // A removed symbol is cut on the base side.
    const trim = parsePatch(utilPatch).hunks[0]
    expect(
      clipHunk(trim, [scopeOf(symbols.find((s) => s.id === 'trim')!, 'src/util/text.ts')!])?.lines.every(
        (l) => l.type !== 'add'
      )
    ).toBe(true)
    // Only context inside the span: nothing to show.
    expect(clipHunk(wide, [{ head: { line: 14, endLine: 20 } }])).toBeNull()
  })

  describe('a symbol with its base range', () => {
    // checkout.ts: formatReceipt (base 18–22) moved away, right above placeOrder (base 23–25, head 18–21).
    // Head line 18 replaces base line 23, the symbol's own first line.
    const mixed = parsePatch(
      [
        'diff --git a/c b/c',
        '--- a/c',
        '+++ b/c',
        '@@ -17,10 +17,8 @@',
        ' keep',
        '-function formatReceipt() {',
        '-  return 1',
        '-}',
        '-',
        '-// end',
        '-export function placeOrder(a) {',
        '+export function placeOrder(a, b) {',
        '   body()',
        '+  more()',
        ' }'
      ].join('\n') + '\n'
    ).hunks
    const placeOrder: Parameters<typeof symbolFiles>[0] = {
      filePath: 'c',
      line: 18,
      endLine: 21,
      status: 'changed',
      baseFilePath: 'c',
      baseLine: 23,
      baseEndLine: 25
    }

    it('keeps the symbol’s replaced first line and drops a neighbour’s deletions', () => {
      expect(shownLines(symbolHunks(mixed, placeOrder))).toEqual([
        'dexport function placeOrder(a) {',
        'aexport function placeOrder(a, b) {',
        'c  body()',
        'a  more()',
        'c}'
      ])
      // Without the base range, the guess keeps what sits just before the first head line too.
      const old = { ...placeOrder, baseLine: undefined, baseEndLine: undefined }
      expect(shownLines(symbolHunks(mixed, old)).some((l) => l.includes('formatReceipt'))).toBe(true)
    })

    it('shows a moved symbol in both files: its head lines, and its removed lines in the file it left', () => {
      const moved = { ...placeOrder, status: 'moved' as const, baseFilePath: 'other' }
      const [here, left] = symbolFiles(moved)
      expect(here.path).toBe('c')
      expect(shownLines(stepHunks(mixed, here)).every((l) => l[0] !== 'd')).toBe(true)
      expect(left).toMatchObject({ path: 'other' })
      // `other` held it at base lines 18–22: those removals show, nothing else
      const other = symbolFiles({ ...moved, baseLine: 18, baseEndLine: 22 })[1]
      const lines = shownLines(stepHunks(mixed, other))
      expect(lines).toHaveLength(5)
      expect(lines.every((l) => l[0] === 'd')).toBe(true)
    })
  })

  it('takes a step’s hunks: its symbols’ lines, and for a file unit the changes outside every symbol', () => {
    const pick = (...stepUnits: string[]) => hunkStarts(stepHunks(store.hunks, stepFiles(units, new Set(stepUnits))[0]))
    expect(pick('src/store.ts#Store.load')).toEqual([20])
    // `save` is a changed symbol, so its hunk is not part of the file's own lines.
    expect(
      hunkStarts(
        stepHunks(store.hunks, {
          ...stepFiles(units, new Set(['src/store.ts']))[0],
          symbols: [{ head: { line: 11, endLine: 14 } }, { head: { line: 20, endLine: 24 } }]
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

  describe('a step’s whole change', () => {
    const patch = (name: string, hunks: string[]) =>
      parsePatch(`diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${hunks.join('')}`).hunks
    const unit = (id: string, path: string, status: ChangeUnit['status'], line: number, endLine: number, over = {}) =>
      ({ id, kind: 'symbol', path, status, test: false, line, endLine, ...over }) as ChangeUnit
    const only = (...u: string[]) => new Set(u)

    it('shows a moved unit in the file it went to and the file it left, with its removed lines', () => {
      const list = [
        unit('new.ts#f', 'new.ts', 'moved', 10, 12, { baseFilePath: 'old.ts', baseLine: 3, baseEndLine: 5 }),
        unit('old.ts#keep', 'old.ts', 'changed', 20, 22, { baseFilePath: 'old.ts', baseLine: 20, baseEndLine: 22 })
      ]
      const files = stepFiles(list, only('new.ts#f'))
      expect(files.map((f) => f.path)).toEqual(['new.ts', 'old.ts'])
      const added = patch('new.ts', ['@@ -9,0 +10,3 @@\n+function f() {\n+  g()\n+}\n'])
      expect(shownLines(stepHunks(added, files[0]))).toEqual(['afunction f() {', 'a  g()', 'a}'])
      const gone = patch('old.ts', [
        '@@ -3,3 +2,0 @@\n-function f() {\n-  g()\n-}\n',
        '@@ -20,1 +19,1 @@\n-old()\n+new()\n'
      ])
      // only the moved unit’s removals: the other unit of old.ts is in another step
      expect(shownLines(stepHunks(gone, files[1]))).toEqual(['dfunction f() {', 'd  g()', 'd}'])
    })

    it('shows a changed unit’s deletion-only hunk', () => {
      const list = [unit('a#x', 'a', 'changed', 5, 7, { baseFilePath: 'a', baseLine: 5, baseEndLine: 9 })]
      const hunks = patch('a', ['@@ -8,2 +7,0 @@\n-one()\n-two()\n'])
      expect(shownLines(stepHunks(hunks, stepFiles(list, only('a#x'))[0]))).toEqual(['done()', 'dtwo()'])
    })

    it('never shows the lines of a unit that is in another step', () => {
      const list = [
        unit('a#x', 'a', 'changed', 1, 3, { baseFilePath: 'a', baseLine: 1, baseEndLine: 3 }),
        unit('a#y', 'a', 'changed', 4, 6, { baseFilePath: 'a', baseLine: 4, baseEndLine: 6 })
      ]
      // one hunk touches both: x edits line 3, y replaces its first line 4
      const hunks = patch('a', ['@@ -3,2 +3,2 @@\n-x3\n-y4\n+X3\n+Y4\n'])
      expect(shownLines(stepHunks(hunks, stepFiles(list, only('a#x'))[0]))).toEqual(['dx3', 'aX3'])
      expect(shownLines(stepHunks(hunks, stepFiles(list, only('a#y'))[0]))).toEqual(['dy4', 'aY4'])
    })

    it('shows a file unit’s lines outside every symbol, not a symbol’s lines in the same hunk', () => {
      const list = [
        { id: 'a', kind: 'file', path: 'a', status: 'file', test: false } as ChangeUnit,
        unit('a#x', 'a', 'changed', 3, 4, { baseFilePath: 'a', baseLine: 2, baseEndLine: 3 })
      ]
      // an import added at line 1, and x edited at its line 3 in the same hunk
      const hunks = patch('a', ['@@ -1,3 +1,4 @@\n imp()\n+imp2()\n function x() {\n-old()\n+new()\n'])
      expect(shownLines(stepHunks(hunks, stepFiles(list, only('a'))[0]))).toEqual(['cimp()', 'aimp2()'])
      expect(shownLines(stepHunks(hunks, stepFiles(list, only('a#x'))[0]))).toEqual([
        'cfunction x() {',
        'dold()',
        'anew()'
      ])
    })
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

describe('the hover hint', () => {
  const files = { 'src/store.ts': storePatch, 'src/util/text.ts': utilPatch }
  const sym = (id: string) => symbols.find((s) => s.id === id)!
  const text = (d: ReturnType<typeof symbolDiff>) =>
    d.flatMap((f) => f.hunks.flatMap((h) => h.lines.map((l) => l.content)))

  it('has a diff for a changed, added, moved or removed symbol, and none for an unchanged one or a container', () => {
    expect(['changed', 'added', 'moved', 'removed'].map((status) => hasOwnDiff({ status }))).toEqual([
      true,
      true,
      true,
      true
    ])
    expect(hasOwnDiff(sym('clean'))).toBe(false)
    expect(hasOwnDiff(sym('Store'))).toBe(false)
  })

  it('cuts the patch to a symbol’s own lines, by file', () => {
    const save = symbolDiff(files, sym('save'))
    expect(save.map((f) => f.path)).toEqual(['src/store.ts'])
    expect(text(save)).toContain('    return this.put(key)')
    expect(text(save)).not.toContain("import b from 'b'")
    expect(text(save)).not.toContain('    return this.get(key)')
    expect(text(symbolDiff(files, sym('trim')))).toContain('export function trim(s) {')
  })

  it('leaves out a file with no text, a too large one and a symbol whose lines did not change', () => {
    expect(symbolDiff({}, sym('save'))).toEqual([])
    expect(symbolDiff({ 'src/store.ts': null }, sym('save'))).toEqual([])
    expect(symbolDiff(files, sym('clean'))).toEqual([])
  })

  it('puts a hint right of and below the point, and flips it left and up near the far edges', () => {
    const area = { w: 1000, h: 600 }
    const cap = { w: 480, h: 320 }
    expect(hintPlace({ x: 100, y: 50 }, area, cap, 12)).toEqual({ left: 112, top: 62, maxWidth: 480, maxHeight: 320 })
    expect(hintPlace({ x: 900, y: 500 }, area, cap, 12)).toEqual({
      right: 112,
      bottom: 112,
      maxWidth: 480,
      maxHeight: 320
    })
  })

  it('keeps the hint inside a small area, on the side with more room', () => {
    const place = hintPlace({ x: 150, y: 40 }, { w: 200, h: 600 }, { w: 480, h: 320 }, 12)
    expect(place).toMatchObject({ right: 62, top: 52, maxWidth: 138, maxHeight: 320 })
    expect(hintPlace({ x: 20, y: 10 }, { w: 200, h: 100 }, { w: 480, h: 320 }, 12)).toMatchObject({
      left: 32,
      top: 22,
      maxWidth: 168,
      maxHeight: 78
    })
  })
})
