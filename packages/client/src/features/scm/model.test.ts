import { describe, it, expect } from 'vitest'
import type { ScmChange, ScmCheckout } from './types.js'
import {
  baseBranchName,
  changeSummary,
  checkoutLabels,
  defaultAgainst,
  dirtyCount,
  fileDir,
  fileName,
  groupCheckouts,
  hunkContext,
  orgScope,
  splitUncommitted,
  threadScope,
  toDiffHunks
} from './model.js'

const co = (over: Partial<ScmCheckout>): ScmCheckout => ({
  id: over.path ?? 'id',
  path: '/w/acme/widget',
  repoRoot: '/w/acme/widget',
  name: 'widget',
  isWorktree: false,
  branch: 'main',
  head: 'h',
  baseRef: 'origin/main',
  ahead: 0,
  behind: 0,
  counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
  pr: null,
  ...over
})
const change = (path: string, status: ScmChange['status'], staged?: boolean): ScmChange => ({
  path,
  status,
  staged,
  additions: 1,
  deletions: 0
})

describe('scm model', () => {
  it('names scopes', () => {
    expect(orgScope('acme')).toBe('org:acme')
    expect(threadScope('t-1')).toBe('thread:t-1')
  })

  it('reads the base branch and picks the default comparison', () => {
    expect(baseBranchName('origin/main')).toBe('main')
    expect(baseBranchName('refs/heads/dev')).toBe('dev')
    expect(baseBranchName('main')).toBe('main')
    expect(baseBranchName(null)).toBe(null)
    expect(defaultAgainst(co({ branch: 'main' }))).toBe('uncommitted')
    expect(defaultAgainst(co({ branch: 'feature' }))).toBe('base')
    expect(defaultAgainst(co({ branch: 'feature', baseRef: null }))).toBe('uncommitted')
  })

  it('summarises counts like the old overview cards', () => {
    expect(changeSummary(co({}))).toEqual({ text: '✓ Clean', clean: true })
    const busy = co({ counts: { staged: 2, unstaged: 1, untracked: 3, conflicted: 1 } })
    expect(changeSummary(busy)).toEqual({ text: '2 staged, 1 modified, 3 untracked, 1 conflicted', clean: false })
    expect(dirtyCount(busy)).toBe(7)
  })

  it('splits uncommitted changes into the Git tab’s sections', () => {
    const s = splitUncommitted([
      change('c.ts', 'conflicted'),
      change('s.ts', 'modified', true),
      change('u.ts', 'modified', false),
      change('n.ts', 'untracked'),
      change('d.ts', 'deleted', true)
    ])
    expect(s.conflicted.map((c) => c.path)).toEqual(['c.ts'])
    expect(s.staged.map((c) => c.path)).toEqual(['s.ts', 'd.ts'])
    expect(s.unstaged.map((c) => c.path)).toEqual(['u.ts'])
    expect(s.untracked.map((c) => c.path)).toEqual(['n.ts'])
  })

  it('groups worktrees under their repo in listed order', () => {
    const main = co({ id: 'm' })
    const wt = co({ id: 'w', path: '/w/acme/widget-wt', isWorktree: true })
    const lone = co({ id: 'l', path: '/w/acme/x-wt', repoRoot: '/w/acme/x', isWorktree: true })
    const groups = groupCheckouts([wt, lone, main])
    expect(groups.map((g) => [g.root, g.main?.id ?? null, g.worktrees.map((w) => w.id)])).toEqual([
      ['/w/acme/widget', 'm', ['w']],
      ['/w/acme/x', null, ['l']]
    ])
  })

  it('labels checkouts, adding the parent directory when two share a name', () => {
    const labels = checkoutLabels([
      { id: 'a', name: '.specs', path: '/w/acme/.specs' },
      { id: 'b', name: '.specs', path: '/w/labs/.specs' },
      { id: 'c', name: 'widget', path: '/w/labs/widget' }
    ])
    expect([labels.get('a'), labels.get('b'), labels.get('c')]).toEqual(['acme/.specs', 'labs/.specs', 'widget'])
  })

  it('maps contract hunks to the renderers’ hunks with line numbers', () => {
    expect(hunkContext('@@ -1,2 +1,3 @@ function f()')).toBe('function f()')
    expect(hunkContext('@@ -1 +1 @@')).toBe('')
    expect(hunkContext('function f()')).toBe('function f()')
    const [h] = toDiffHunks([
      {
        header: '@@ -10,3 +10,3 @@ ctx',
        oldStart: 10,
        oldLines: 3,
        newStart: 10,
        newLines: 3,
        lines: [' a', '-b', '+c', '\\ No newline at end of file', ' d']
      }
    ])
    expect(h.header).toBe('ctx')
    expect([h.oldCount, h.newCount]).toEqual([3, 3])
    expect(h.lines).toEqual([
      { type: 'context', content: 'a', oldLine: 10, newLine: 10 },
      { type: 'del', content: 'b', oldLine: 11 },
      { type: 'add', content: 'c', newLine: 11 },
      { type: 'header', content: '\\ No newline at end of file' },
      { type: 'context', content: 'd', oldLine: 12, newLine: 12 }
    ])
  })

  it('splits a path into directory and name', () => {
    expect([fileDir('a/b/c.ts'), fileName('a/b/c.ts')]).toEqual(['a/b/', 'c.ts'])
    expect([fileDir('c.ts'), fileName('c.ts')]).toEqual(['', 'c.ts'])
  })
})
