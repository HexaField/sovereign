import { describe, it, expect } from 'vitest'
import type { ScmCheckout } from '../scm/types.js'
import {
  againstFor,
  contextForCheckout,
  sortCheckouts,
  totals,
  uniqueByPath,
  UNCOMMITTED,
  viewLabel,
  visibleCheckouts
} from './diff-model.js'

const co = (id: string, over: Partial<ScmCheckout> = {}): ScmCheckout => ({
  id,
  path: `/w/acme/${id}`,
  repoRoot: `/w/acme/${id}`,
  name: id,
  isWorktree: false,
  branch: 'feature',
  head: 'h',
  baseRef: 'origin/main',
  ahead: 0,
  behind: 0,
  counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
  pr: null,
  ...over
})

describe('Diff tab model', () => {
  it('reads a picked commit, uncommitted work, or the checkout’s default', () => {
    expect(againstFor('abc123', co('a'))).toBe('commit:abc123')
    expect(againstFor(UNCOMMITTED, co('a'))).toBe('uncommitted')
    expect(againstFor(null, co('a'))).toBe('base')
    expect(againstFor(null, co('a', { branch: 'main' }))).toBe('uncommitted')
  })

  it('puts the busiest checkout first and a missing one last', () => {
    const quiet = co('quiet')
    const dirty = co('dirty', { counts: { staged: 1, unstaged: 2, untracked: 0, conflicted: 0 } })
    const ahead = co('ahead', { ahead: 1 })
    const gone = co('gone', { missing: true })
    expect(sortCheckouts([gone, quiet, ahead, dirty]).map((c) => c.id)).toEqual(['dirty', 'ahead', 'quiet', 'gone'])
  })

  it('shows only the pinned checkout when the thread has a pin', () => {
    const list = [co('a'), co('b')]
    expect(visibleCheckouts(list, null)).toBe(list)
    expect(visibleCheckouts(list, '/w/acme/b/').map((c) => c.id)).toEqual(['b'])
    expect(visibleCheckouts(list, '/elsewhere')).toEqual([])
  })

  it('finds the commit list’s git context by checkout path', () => {
    const ctxs = [{ repoRoot: '/w/acme/a/', commits: [] }, { repoRoot: '/w/acme/b' }] as never
    expect(contextForCheckout(ctxs, co('a'))).toBe((ctxs as unknown[])[0])
    expect(contextForCheckout(ctxs, co('c'))).toBe(null)
    expect(contextForCheckout(null, co('a'))).toBe(null)
  })

  it('lists a file staged and changed once, with both counts', () => {
    const rows = uniqueByPath([
      { path: 'a.ts', status: 'modified', staged: true, additions: 1, deletions: 2 },
      { path: 'b.ts', status: 'added', additions: 4, deletions: 0 },
      { path: 'a.ts', status: 'modified', staged: false, additions: 3, deletions: 0 }
    ])
    expect(rows.map((r) => [r.path, r.additions, r.deletions])).toEqual([
      ['a.ts', 4, 2],
      ['b.ts', 4, 0]
    ])
    expect(totals(rows)).toEqual({ additions: 8, deletions: 2 })
  })

  it('labels the view', () => {
    expect(viewLabel(UNCOMMITTED, 'uncommitted')).toBe('Uncommitted')
    expect(viewLabel('abcdef12345', 'commit:abcdef12345')).toBe('Commit abcdef1')
    expect(viewLabel(null, 'base')).toBe('Branch diff')
    expect(viewLabel(null, 'uncommitted')).toBe('Uncommitted')
  })
})
