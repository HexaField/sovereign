// The Git tab's pieces rendered (Solid's SSR build) from contract-shaped data served by a real `scm` store over a
// fake api. Effects do not run here, so these check what a first paint shows: the overview cards, the detail's
// sections, and the read-only worktree.

import { describe, it, expect, afterEach } from 'vitest'
import { renderToString } from 'solid-js/web'
import type { ScmApi } from '../../../scm/api.js'
import { createScmStore, type ScmSocket, type ScmStore } from '../../../scm/store.js'
import type { ScmChanges, ScmCheckout, ScmFileDiff, ScmStatus } from '../../../scm/types.js'
import { GitOverview } from './GitOverview.js'
import { GitDetail } from './GitDetail.js'
import { InlineDiff } from './InlineDiff.js'

const checkout = (id: string, over: Partial<ScmCheckout> = {}): ScmCheckout => ({
  id,
  path: `/w/acme/${id}`,
  repoRoot: `/w/acme/${id}`,
  name: id,
  isWorktree: false,
  branch: 'main',
  head: 'a1b2c3d',
  baseRef: 'origin/main',
  ahead: 0,
  behind: 0,
  counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
  pr: null,
  ...over
})

const widget = checkout('widget', {
  ahead: 2,
  behind: 1,
  counts: { staged: 1, unstaged: 1, untracked: 1, conflicted: 1 }
})
const widgetWt = checkout('widget-wt', { repoRoot: '/w/acme/widget', isWorktree: true, branch: 'topic' })
const site = checkout('site')
const gone = checkout('gone', { missing: true })

const changes: ScmChanges = {
  checkout: 'widget',
  against: 'uncommitted',
  changes: [
    { path: 'src/merge.ts', status: 'conflicted', staged: false, additions: 0, deletions: 0 },
    { path: 'src/a.ts', status: 'modified', staged: true, additions: 3, deletions: 1 },
    { path: 'src/a.ts', status: 'modified', staged: false, additions: 1, deletions: 0 },
    { path: 'notes.md', status: 'untracked', additions: 4, deletions: 0 }
  ]
}

const diff: ScmFileDiff = {
  checkout: 'widget',
  against: 'uncommitted',
  file: 'src/a.ts',
  hunks: [
    { header: '@@ -1,2 +1,2 @@ main()', oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '+c'] }
  ]
}

const status: ScmStatus = { scope: 'org:acme', checkouts: [widget, widgetWt, site, gone], generatedAt: 't0' }

/** A store over an api that answers at once from the fixtures. */
function preloadedStore(): ScmStore {
  const api: ScmApi = {
    status: async () => status,
    changes: async (c, a) => ({ ...changes, checkout: c, against: a, changes: c === 'widget' ? changes.changes : [] }),
    fileDiff: async () => diff
  }
  const ws: ScmSocket = { connected: () => true, on: () => () => {}, send: () => {} }
  return createScmStore({
    api,
    ws,
    doc: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }
  })
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

/** Visible text, tags dropped and whitespace collapsed. */
const text = (html: string) =>
  html
    .replace(/<!--[^]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()

let store: ScmStore
afterEach(() => store?.dispose())

describe('Git tab rendering from contract data', () => {
  it('the overview shows each checkout’s card, worktrees under their repo, and a repo gone from disk', () => {
    const html = renderToString(() => (
      <GitOverview
        checkouts={status.checkouts}
        loading={false}
        error={null}
        detecting={false}
        onDetect={() => {}}
        onOpen={() => {}}
      />
    ))
    const t = text(html)
    expect(t).toContain('widget ⎇ main ↑2 ↓1 1 staged, 1 modified, 1 untracked, 1 conflicted')
    expect(t).toContain('worktree widget-wt ⎇ topic ✓ Clean')
    expect(t).toContain('site ⎇ main ✓ Clean')
    expect(t).toContain('gone Repo not found on disk')
    // The worktree card sits right after its repo's card
    expect(html.indexOf('data-checkout="widget-wt"')).toBeGreaterThan(html.indexOf('data-checkout="widget"'))
    expect(html.indexOf('data-checkout="widget-wt"')).toBeLessThan(html.indexOf('data-checkout="site"'))
  })

  it('the overview offers to detect repos when the scope has none', () => {
    const t = text(
      renderToString(() => (
        <GitOverview
          checkouts={[]}
          loading={false}
          error={null}
          detecting={false}
          onDetect={() => {}}
          onOpen={() => {}}
        />
      ))
    )
    expect(t).toContain('No repositories found')
    expect(t).toContain('Detect repos')
  })

  it('the detail splits the store’s uncommitted changes into sections, with actions for a project checkout', async () => {
    store = preloadedStore()
    store.changes('widget', 'uncommitted')
    await flush()
    const t = text(
      renderToString(() => (
        <GitDetail store={store} scope="org:acme" checkout={widget} target={{ orgId: 'acme', projectId: 'p-widget' }} />
      ))
    )
    expect(t).toMatch(/Merge Conflicts.*merge\.ts/)
    expect(t).toMatch(/Staged Changes.*Unstage All.*a\.ts/)
    expect(t).toMatch(/Changes.*Stage All.*a\.ts/)
    expect(t).toMatch(/Untracked.*notes\.md/)
    expect(t).not.toContain('Working tree clean')
    expect(t).not.toContain('read-only')
    expect(t).toContain('main')
  })

  it('a worktree’s detail is read-only: changes show, no stage or commit', async () => {
    store = preloadedStore()
    const wt = { ...widget, id: 'widget', isWorktree: true }
    store.changes('widget', 'uncommitted')
    await flush()
    const t = text(renderToString(() => <GitDetail store={store} scope="org:acme" checkout={wt} target={null} />))
    expect(t).toContain('Worktree: read-only here (no project to act through)')
    expect(t).toContain('notes.md')
    expect(t).not.toContain('Stage All')
    expect(t).not.toContain('Unstage All')
  })

  it('a clean checkout says so, and a missing one says it is gone', async () => {
    store = preloadedStore()
    store.changes('site', 'uncommitted')
    await flush()
    const clean = text(renderToString(() => <GitDetail store={store} scope="org:acme" checkout={site} target={null} />))
    expect(clean).toContain('✓ Working tree clean')
    const missing = text(
      renderToString(() => <GitDetail store={store} scope="org:acme" checkout={gone} target={null} />)
    )
    expect(missing).toContain('Repo not found on disk')
    expect(missing).not.toContain('Staged Changes')
  })

  it('the detail shows Loading… until the store has the changes', () => {
    store = preloadedStore()
    const t = text(renderToString(() => <GitDetail store={store} scope="org:acme" checkout={widget} target={null} />))
    expect(t).toContain('Loading…')
  })

  it('the inline diff renders the store’s file diff', async () => {
    store = preloadedStore()
    const res = store.fileDiff('widget', 'uncommitted', 'src/a.ts')
    await flush()
    const t = text(renderToString(() => <InlineDiff path="src/a.ts" diff={res} onClose={() => {}} />))
    expect(t).toContain('src/a.ts')
    expect(t).toMatch(/@@ -1,2 \+1,2 @@ main\(\) a -b \+c/)
  })
})
