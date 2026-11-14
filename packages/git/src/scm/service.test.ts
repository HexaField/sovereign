import fs from 'node:fs'
import path from 'node:path'
import { runGit } from '@sovereign/primitives'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createScmService, type ScmGit, type ScmServiceDeps } from './service.js'
import { checkoutIdOf, ScmError } from './types.js'
import { commitAll, g, gTry, initRepo, tempDir, write } from './test-repos.js'

let root: string
let threads: Record<string, string[]>
let orgs: Record<string, string[]>
let calls: string[][]

const countingGit: ScmGit = (cwd, args, opts) => {
  calls.push(args)
  return runGit(cwd, args, { lane: 'interactive', ...opts })
}

function service(extra: Partial<ScmServiceDeps> = {}) {
  return createScmService({
    threadRepos: (id) => threads[id],
    orgProjects: (id) => orgs[id],
    roots: () => [root],
    git: countingGit,
    cacheTtlMs: 60_000,
    ...extra
  })
}

async function rejection(p: Promise<unknown>): Promise<ScmError> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(ScmError)
    return err as ScmError
  }
  throw new Error('expected a rejection')
}

beforeEach(() => {
  root = tempDir()
  threads = {}
  orgs = {}
  calls = []
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('scm status', () => {
  it('counts staged, unstaged, untracked and conflicted paths', async () => {
    const repo = initRepo(path.join(root, 'app'))
    write(repo, 'c.txt', 'base\n')
    commitAll(repo, 'c')
    g(repo, 'checkout', '-q', '-b', 'side')
    write(repo, 'c.txt', 'side\n')
    commitAll(repo, 'side')
    g(repo, 'checkout', '-q', 'main')
    write(repo, 'c.txt', 'main\n')
    commitAll(repo, 'main')
    gTry(repo, 'merge', '-q', 'side')
    write(repo, 'staged.txt', 'new\n')
    g(repo, 'add', 'staged.txt')
    write(repo, 'a.txt', 'one\nTWO\nthree\n')
    write(repo, 'u1.txt', 'x\n')
    write(repo, 'dir/u2.txt', 'y\n')
    threads.t1 = [repo]

    const st = await service().status('thread:t1')
    expect(st.scope).toBe('thread:t1')
    expect(st.checkouts).toHaveLength(1)
    const c = st.checkouts[0]
    expect(c).toMatchObject({
      id: checkoutIdOf(repo),
      path: repo,
      repoRoot: repo,
      name: 'app',
      isWorktree: false,
      branch: 'main',
      head: g(repo, 'rev-parse', 'HEAD'),
      baseRef: null,
      ahead: 0,
      behind: 0,
      pr: null,
      counts: { staged: 1, unstaged: 1, untracked: 2, conflicted: 1 }
    })
    expect(Number.isNaN(Date.parse(st.generatedAt))).toBe(false)
  })

  it('lists an org repo and its worktrees, resolving the worktree git dir', async () => {
    const repo = initRepo(path.join(root, 'org', 'app'))
    const wt = path.join(root, 'org', 'app-feature')
    g(repo, 'worktree', 'add', '-q', '-b', 'feature', wt)
    write(wt, 'f.txt', 'f\n')
    g(wt, 'add', 'f.txt')
    orgs.o1 = [repo]

    const scm = service()
    const st = await scm.status('org:o1')
    expect(st.checkouts.map((c) => [c.path, c.repoRoot, c.isWorktree, c.branch])).toEqual([
      [repo, repo, false, 'main'],
      [wt, repo, true, 'feature']
    ])
    expect(st.checkouts[1].counts.staged).toBe(1)
    expect(st.checkouts[0].counts.staged).toBe(0)

    const targets = await scm.watchTargets('org:o1')
    expect(targets?.[1]).toMatchObject({
      path: wt,
      gitDir: path.join(repo, '.git', 'worktrees', 'app-feature'),
      commonDir: path.join(repo, '.git')
    })
  })

  it('lists a thread repo gone from disk as missing', async () => {
    const gone = path.join(root, 'gone')
    threads.t1 = [gone]
    const st = await service().status('thread:t1')
    expect(st.checkouts).toEqual([expect.objectContaining({ path: gone, missing: true, branch: null })])
  })

  it('reuses the cached status until a commit or a stage changes the git dir', async () => {
    const repo = initRepo(path.join(root, 'app'))
    threads.t1 = [repo]
    const scm = service()
    const first = await scm.status('thread:t1')
    expect(calls.some((a) => a.includes('status'))).toBe(true)

    calls = []
    const again = await scm.status('thread:t1')
    expect(calls.filter((a) => a.includes('status'))).toEqual([])
    expect(again.checkouts[0]).toEqual(first.checkouts[0])

    write(repo, 'b.txt', 'b\n')
    g(repo, 'add', 'b.txt')
    calls = []
    const staged = await scm.status('thread:t1')
    expect(calls.filter((a) => a.includes('status'))).toHaveLength(1)
    expect(staged.checkouts[0].counts.staged).toBe(1)

    g(repo, 'commit', '-q', '-m', 'b')
    calls = []
    const committed = await scm.status('thread:t1')
    expect(calls.filter((a) => a.includes('status'))).toHaveLength(1)
    expect(committed.checkouts[0].counts.staged).toBe(0)
    expect(committed.checkouts[0].head).toBe(g(repo, 'rev-parse', 'HEAD'))

    // A work-tree edit touches no git file: only invalidate() (the watcher) drops the entry.
    write(repo, 'a.txt', 'changed\n')
    scm.invalidate(repo)
    const edited = await scm.status('thread:t1')
    expect(edited.checkouts[0].counts.unstaged).toBe(1)
  })

  it('takes the PR from prFor and refuses a bad or unknown scope', async () => {
    const repo = initRepo(path.join(root, 'app'))
    threads.t1 = [repo]
    const scm = service({
      prFor: (p, branch) =>
        p === repo && branch === 'main'
          ? { number: 7, url: 'https://example.com/pr/7', state: 'open', ci: 'passing' }
          : null
    })
    expect((await scm.status('thread:t1')).checkouts[0].pr).toEqual({
      number: 7,
      url: 'https://example.com/pr/7',
      state: 'open',
      ci: 'passing'
    })
    expect((await rejection(scm.status('thread:nope'))).status).toBe(404)
    expect((await rejection(scm.status('repo:x'))).status).toBe(400)
  })
})

/** A clone of an upstream on `feature`: one commit ahead, and main advanced upstream after the branch point. */
function branchedClone(): { clone: string; upstream: string } {
  const upstream = initRepo(path.join(root, 'upstream'))
  const clone = path.join(root, 'clone')
  g(root, 'clone', '-q', upstream, clone)
  g(clone, 'config', 'commit.gpgsign', 'false')
  g(clone, 'checkout', '-q', '-b', 'feature')
  write(clone, 'feature.txt', 'feature work\n')
  commitAll(clone, 'feature')
  write(upstream, 'main-only.txt', 'main work\n')
  commitAll(upstream, 'main moves on')
  g(clone, 'fetch', '-q', 'origin')
  return { clone, upstream }
}

describe('scm changes', () => {
  it('base: changes since the merge base with origin/HEAD, not main-only changes', async () => {
    const { clone } = branchedClone()
    threads.t1 = [clone]
    const scm = service()
    const c = (await scm.status('thread:t1')).checkouts[0]
    expect(c).toMatchObject({ branch: 'feature', baseRef: 'origin/main', ahead: 1, behind: 1 })

    const res = await scm.changes(c.id, 'base')
    expect(res.base).toBe(g(clone, 'merge-base', 'HEAD', 'origin/main'))
    expect(res.changes).toEqual([{ path: 'feature.txt', status: 'added', additions: 1, deletions: 0 }])
  })

  it('base: prefers the branch upstream as base ref', async () => {
    const { clone } = branchedClone()
    g(clone, 'checkout', '-q', 'main')
    write(clone, 'local.txt', 'l\n')
    commitAll(clone, 'local')
    threads.t1 = [clone]
    const c = (await service().status('thread:t1')).checkouts[0]
    expect(c).toMatchObject({ branch: 'main', baseRef: 'origin/main', ahead: 1, behind: 1 })
  })

  it('uncommitted: staged, unstaged and untracked entries with a staged flag, renames with oldPath', async () => {
    const repo = initRepo(path.join(root, 'app'))
    write(repo, 'old.txt', 'line 1\nline 2\nline 3\nline 4\n')
    commitAll(repo, 'old')
    g(repo, 'mv', 'old.txt', 'new.txt')
    write(repo, 'a.txt', 'one\ntwo\nthree\nfour\n')
    g(repo, 'add', 'a.txt')
    write(repo, 'a.txt', 'zero\none\ntwo\nthree\nfour\n')
    write(repo, 'untracked.txt', 'u1\nu2')
    threads.t1 = [repo]
    const scm = service()
    const id = (await scm.status('thread:t1')).checkouts[0].id

    const res = await scm.changes(id, 'uncommitted')
    expect(res).toMatchObject({ checkout: id, against: 'uncommitted' })
    expect(res.changes).toEqual(
      expect.arrayContaining([
        { path: 'a.txt', status: 'modified', staged: true, additions: 1, deletions: 0 },
        { path: 'a.txt', status: 'modified', staged: false, additions: 1, deletions: 0 },
        { path: 'new.txt', oldPath: 'old.txt', status: 'renamed', staged: true, additions: 0, deletions: 0 },
        { path: 'untracked.txt', status: 'untracked', staged: false, additions: 2, deletions: 0 }
      ])
    )
    expect(res.changes).toHaveLength(4)
    // Defaults to uncommitted
    expect((await scm.changes(id, undefined)).changes).toHaveLength(4)

    const diff = await scm.diff(id, 'uncommitted', 'new.txt')
    expect(diff).toMatchObject({ file: 'new.txt', oldPath: 'old.txt', hunks: [] })
    const untracked = await scm.diff(id, 'uncommitted', 'untracked.txt')
    expect(untracked.hunks).toEqual([
      expect.objectContaining({
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 2,
        lines: ['+u1', '+u2', '\\ No newline at end of file']
      })
    ])
  })

  it('commit:<sha>: that commit against its first parent, binary files flagged', async () => {
    const repo = initRepo(path.join(root, 'app'))
    write(repo, 'img.bin', Buffer.from([0, 1, 2, 3, 0, 255]))
    write(repo, 'a.txt', 'one\ntwo\nthree\nfour\n')
    const sha = commitAll(repo, 'binary')
    write(repo, 'later.txt', 'later\n')
    commitAll(repo, 'later')
    threads.t1 = [repo]
    const scm = service()
    const id = (await scm.status('thread:t1')).checkouts[0].id

    const res = await scm.changes(id, `commit:${sha.slice(0, 10)}`)
    expect(res.base).toBe(g(repo, 'rev-parse', `${sha}^`))
    expect(res.against).toBe(`commit:${sha.slice(0, 10)}`)
    expect(res.changes).toEqual([
      { path: 'a.txt', status: 'modified', additions: 1, deletions: 0 },
      { path: 'img.bin', status: 'added', additions: 0, deletions: 0, binary: true }
    ])
    const bin = await scm.diff(id, `commit:${sha}`, 'img.bin')
    expect(bin).toMatchObject({ file: 'img.bin', binary: true, hunks: [] })

    // The root commit diffs against the empty tree.
    const rootSha = g(repo, 'rev-list', '--max-parents=0', 'HEAD')
    const first = await scm.changes(id, `commit:${rootSha}`)
    expect(first.changes).toEqual([{ path: 'a.txt', status: 'added', additions: 3, deletions: 0 }])

    expect((await rejection(scm.changes(id, 'commit:deadbeefdeadbeef'))).status).toBe(404)
  })

  it('refuses a bad against', async () => {
    const repo = initRepo(path.join(root, 'app'))
    threads.t1 = [repo]
    const scm = service()
    const id = (await scm.status('thread:t1')).checkouts[0].id
    for (const bad of ['turn:1', 'commit:', 'commit:xyz', 'commit:--output=x', 'HEAD', ['base', 'base']]) {
      expect((await rejection(scm.changes(id, bad))).status).toBe(400)
    }
    // base without any base ref
    expect((await rejection(scm.changes(id, 'base'))).status).toBe(400)
  })
})

describe('scm diff', () => {
  it('splits one file into hunks, with a removed line starting "-- "', async () => {
    const repo = initRepo(path.join(root, 'app'))
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    lines[2] = '-- a sql comment'
    write(repo, 'q.sql', lines.join('\n') + '\n')
    commitAll(repo, 'sql')
    const next = [...lines]
    next.splice(2, 1)
    next[25] = 'line 27 changed'
    write(repo, 'q.sql', next.join('\n') + '\n')
    threads.t1 = [repo]
    const scm = service()
    const id = (await scm.status('thread:t1')).checkouts[0].id

    const d = await scm.diff(id, 'uncommitted', 'q.sql')
    expect(d).toMatchObject({ checkout: id, against: 'uncommitted', file: 'q.sql' })
    expect(d.hunks).toHaveLength(2)
    expect(d.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 6, newStart: 1, newLines: 5 })
    expect(d.hunks[0].lines).toContain('--- a sql comment')
    expect(d.hunks[1].lines).toEqual(expect.arrayContaining(['-line 27', '+line 27 changed']))

    // A file with no change: no hunks.
    expect((await scm.diff(id, 'uncommitted', 'a.txt')).hunks).toEqual([])
  })

  it('refuses paths that leave the checkout', async () => {
    const repo = initRepo(path.join(root, 'app'))
    const outside = tempDir('scm-outside-')
    write(outside, 'secret.txt', 's\n')
    fs.symlinkSync(outside, path.join(repo, 'link'))
    threads.t1 = [repo]
    const scm = service()
    const id = (await scm.status('thread:t1')).checkouts[0].id
    try {
      for (const bad of [
        '../x',
        'a/../../x',
        '/etc/passwd',
        '.git/config',
        'sub/.git/HEAD',
        'link/secret.txt',
        '',
        'a\0b',
        'a\\..\\b'
      ]) {
        expect((await rejection(scm.diff(id, 'uncommitted', bad))).status, bad).toBe(400)
      }
      expect((await rejection(scm.diff(id, 'uncommitted', undefined))).status).toBe(400)
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('answers 404 for an unknown checkout or one outside the roots and listed scopes', async () => {
    const repo = initRepo(path.join(root, 'app'))
    const elsewhere = initRepo(tempDir('scm-elsewhere-'))
    try {
      const scm = service()
      for (const id of [
        'nope',
        checkoutIdOf('/nonexistent/repo'),
        checkoutIdOf(elsewhere),
        'a/b',
        checkoutIdOf(`${repo}/../app`),
        checkoutIdOf(`${repo}/`)
      ]) {
        expect((await rejection(scm.changes(id, 'uncommitted'))).status, id).toBe(404)
      }
      // Under a root: resolves without a listing. A subdirectory of a checkout is not a checkout.
      expect((await scm.changes(checkoutIdOf(repo), 'uncommitted')).changes).toEqual([])
      fs.mkdirSync(path.join(repo, 'sub'))
      expect((await rejection(scm.changes(checkoutIdOf(path.join(repo, 'sub')), 'uncommitted'))).status).toBe(404)
      // Outside the roots: resolves once a scope lists it.
      threads.t2 = [elsewhere]
      await scm.status('thread:t2')
      expect((await scm.changes(checkoutIdOf(elsewhere), 'uncommitted')).changes).toEqual([])
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})
