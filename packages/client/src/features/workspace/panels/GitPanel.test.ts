import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ScmCheckout } from '../../scm/types.js'
import {
  checkoutForProject,
  fetchBranches,
  fetchCommits,
  postGit,
  projectForCheckout,
  type Project
} from './git-panel-load.js'
import { relativeTime } from './git/CommitLog.js'
import { canCreateBranch, filterBranches } from './git/BranchPicker.js'
import { hunkHeaderLine, inlineDiffLines, inlineLineClass } from './git/InlineDiff.js'
import { statusBadge, statusClass } from './git/FileSection.js'

const checkout = (over: Partial<ScmCheckout> = {}): ScmCheckout => ({
  id: 'L3cvYWNtZS93aWRnZXQ',
  path: '/w/acme/widget',
  repoRoot: '/w/acme/widget',
  name: 'widget',
  isWorktree: false,
  branch: 'main',
  head: 'abc1234',
  baseRef: 'origin/main',
  ahead: 0,
  behind: 0,
  counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
  pr: null,
  ...over
})

const projects: Project[] = [
  { id: 'p-widget', name: 'widget', repoPath: '/w/acme/widget/' },
  { id: 'p-site', name: 'site', repoPath: '/w/acme/site' }
]

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Git tab: checkout ↔ org project (the old action routes take a project)', () => {
  it('maps a main checkout to the project with its repo path (trailing slash ignored)', () => {
    expect(projectForCheckout(projects, checkout())?.id).toBe('p-widget')
    expect(projectForCheckout(projects, checkout({ path: '/w/acme/other' }))).toBe(null)
  })

  it('gives a worktree no project, so its detail is read-only', () => {
    const wt = checkout({ path: '/w/acme/widget-wt', isWorktree: true })
    expect(projectForCheckout([...projects, { id: 'x', name: 'wt', repoPath: '/w/acme/widget-wt' }], wt)).toBe(null)
  })

  it('finds the workspace’s active project among the scope’s checkouts', () => {
    const wt = checkout({ id: 'wt', path: '/w/acme/widget', isWorktree: true })
    const main = checkout()
    expect(checkoutForProject([wt, main], projects[0])?.id).toBe(main.id)
    expect(checkoutForProject([main], projects[1])).toBe(null)
    expect(checkoutForProject([main], undefined)).toBe(null)
  })
})

describe('Git tab: old routes through apiFetch', () => {
  it('posts an action with the org and project, and throws the server’s error text', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ ok: true }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'nothing to commit' }), { status: 400 }))
    vi.stubGlobal('fetch', fetchMock)
    await postGit('stage', 'o', 'p', { paths: ['a.ts'] })
    expect(fetchMock.mock.calls[0][0]).toBe('/api/git/stage')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ orgId: 'o', projectId: 'p', paths: ['a.ts'] })
    await expect(postGit('commit', 'o', 'p', { message: 'm' })).rejects.toThrow('nothing to commit')
  })

  it('reads branches and the log, empty on failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok(['main', 'dev']))
      .mockResolvedValueOnce(new Response('', { status: 500 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await fetchBranches('o 1', 'p')).toEqual(['main', 'dev'])
    expect(fetchMock.mock.calls[0][0]).toBe('/api/git/branches?orgId=o+1&projectId=p')
    expect(await fetchCommits('o', 'p')).toEqual([])
    expect(fetchMock.mock.calls[1][0]).toBe('/api/git/log?orgId=o&projectId=p&limit=20')
  })
})

describe('Git tab pieces', () => {
  it('badges and colours a change by status', () => {
    expect(
      ['added', 'modified', 'deleted', 'renamed', 'conflicted', 'untracked'].map((s) => statusBadge(s as never))
    ).toEqual(['A', 'M', 'D', 'R', 'U', '?'])
    expect(statusClass('deleted')).toContain('--c-error')
    expect(statusClass('added')).toContain('--c-success')
  })

  it('filters branches and offers create only for a new name', () => {
    expect(filterBranches(['main', 'Feature/x', 'dev'], 'feat')).toEqual(['Feature/x'])
    expect(filterBranches(['main'], '')).toEqual(['main'])
    expect(canCreateBranch(['main'], 'main')).toBe(false)
    expect(canCreateBranch(['main'], ' topic ')).toBe(true)
    expect(canCreateBranch(['main'], '  ')).toBe(false)
  })

  it('shows relative commit times', () => {
    const now = Date.parse('2026-11-14T12:00:00Z')
    expect(relativeTime('2026-11-14T11:59:30Z', now)).toBe('just now')
    expect(relativeTime('2026-11-14T11:55:00Z', now)).toBe('5m ago')
    expect(relativeTime('2026-11-14T09:00:00Z', now)).toBe('3h ago')
    expect(relativeTime('2026-11-12T12:00:00Z', now)).toBe('2d ago')
    expect(relativeTime('2026-07-14T12:00:00Z', now)).toBe('4mo ago')
    expect(relativeTime('2025-10-14T12:00:00Z', now)).toBe('1y ago')
  })

  it('renders an inline diff from contract hunks, with or without the server’s @@ markers', () => {
    const lines = inlineDiffLines({
      checkout: 'c',
      against: 'uncommitted',
      file: 'a.ts',
      hunks: [
        {
          header: '@@ -1,2 +1,2 @@ fn()',
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 2,
          lines: [' a', '-b', '+c']
        },
        { header: 'other()', oldStart: 9, oldLines: 1, newStart: 9, newLines: 1, lines: ['-x', '+y'] }
      ]
    })
    expect(lines).toEqual(['@@ -1,2 +1,2 @@ fn()', ' a', '-b', '+c', '@@ -9,1 +9,1 @@ other()', '-x', '+y'])
    expect(hunkHeaderLine({ header: '', oldStart: 1, oldLines: 0, newStart: 1, newLines: 3, lines: [] })).toBe(
      '@@ -1,0 +1,3 @@'
    )
    expect(inlineDiffLines({ checkout: 'c', against: 'uncommitted', file: 'b.png', binary: true, hunks: [] })).toEqual([
      'Binary file'
    ])
    expect(inlineDiffLines({ checkout: 'c', against: 'uncommitted', file: 'e', hunks: [] })).toEqual(['(no changes)'])
    expect(inlineLineClass('+x')).toContain('--c-success')
    expect(inlineLineClass('-x')).toContain('--c-error')
    expect(inlineLineClass('@@ x')).toContain('--c-accent')
  })
})
