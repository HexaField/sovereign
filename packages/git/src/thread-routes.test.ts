import { describe, it, expect, vi, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createThreadGitRoutes, type ThreadRepoResolver } from './thread-routes.js'
import type { GitCli } from './git.js'

// Minimal GitCli mock
function mockGitCli(overrides: Partial<GitCli> = {}): GitCli {
  return {
    status: vi.fn().mockResolvedValue({
      branch: 'feat-branch',
      ahead: 0,
      behind: 0,
      staged: [],
      modified: [],
      untracked: []
    }),
    stage: vi.fn(),
    unstage: vi.fn(),
    commit: vi.fn(),
    push: vi.fn(),
    pull: vi.fn(),
    branches: vi.fn().mockResolvedValue(['main', 'feat-branch']),
    checkout: vi.fn(),
    log: vi.fn().mockResolvedValue([]),
    diff: vi.fn().mockResolvedValue(''),
    repoRoot: vi.fn().mockResolvedValue('/home/user/project'),
    defaultBranch: vi.fn().mockResolvedValue('main'),
    mergeBase: vi.fn().mockResolvedValue('abc123'),
    branchDiffStat: vi.fn().mockResolvedValue([
      { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 3 },
      { path: 'src/b.ts', status: 'added', additions: 25, deletions: 0 }
    ]),
    branchDiff: vi.fn().mockResolvedValue('diff --git a/src/a.ts b/src/a.ts\n...'),
    remoteUrl: vi.fn().mockResolvedValue('git@github.com:hexafield/sovereign.git'),
    aheadCount: vi.fn().mockResolvedValue(5),
    commitDiff: vi.fn().mockResolvedValue(''),
    branchCommits: vi.fn().mockResolvedValue([]),
    uncommittedDiff: vi.fn().mockResolvedValue(''),
    ...overrides
  }
}

function makeApp(gitCli: GitCli, resolveRepos: ThreadRepoResolver) {
  const app = express()
  app.use(createThreadGitRoutes(gitCli, resolveRepos))
  return app
}

const tmpDirs: string[] = []
// The git-context route skips repo paths that do not exist on disk, so tests
// point the resolver at real directories.
function tmpRepo(prefix = 'repo-'): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true })
})

describe('GET /api/threads/:threadId/git-context: shared and cached builds', () => {
  it('runs one build for concurrent requests and reuses it within the TTL', async () => {
    const cli = mockGitCli()
    const dir = tmpRepo()
    const app = express().use(createThreadGitRoutes(cli, () => [dir], { contextTtlMs: 60_000 }))
    await Promise.all([
      request(app).get('/api/threads/t1/git-context'),
      request(app).get('/api/threads/t2/git-context')
    ])
    expect(cli.status).toHaveBeenCalledTimes(1)
    await request(app).get('/api/threads/t1/git-context')
    expect(cli.status).toHaveBeenCalledTimes(1)
  })

  it('builds again once the TTL has passed', async () => {
    const cli = mockGitCli()
    const dir = tmpRepo()
    const app = express().use(createThreadGitRoutes(cli, () => [dir], { contextTtlMs: 0 }))
    await request(app).get('/api/threads/t1/git-context')
    await request(app).get('/api/threads/t1/git-context')
    expect(cli.status).toHaveBeenCalledTimes(2)
  })

  it('stamps a cached build when it settles, so a build slower than the TTL is still reused', async () => {
    const slowStatus = vi.fn(
      () =>
        new Promise((r) =>
          setTimeout(
            () =>
              r({
                branch: 'feat-branch',
                ahead: 0,
                behind: 0,
                staged: [],
                modified: [],
                untracked: [],
                conflicted: []
              }),
            120
          )
        )
    )
    const cli = mockGitCli({ status: slowStatus as unknown as GitCli['status'] })
    const dir = tmpRepo()
    const app = express().use(createThreadGitRoutes(cli, () => [dir], { contextTtlMs: 80 }))
    await request(app).get('/api/threads/t1/git-context')
    await request(app).get('/api/threads/t1/git-context')
    expect(slowStatus).toHaveBeenCalledTimes(1)
  })

  it('does not cache a failed build', async () => {
    const cli = mockGitCli({
      defaultBranch: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue('main')
    })
    const dir = tmpRepo()
    const app = express().use(createThreadGitRoutes(cli, () => [dir], { contextTtlMs: 60_000 }))
    expect((await request(app).get('/api/threads/t1/git-context')).body.contexts).toHaveLength(0)
    expect((await request(app).get('/api/threads/t1/git-context')).body.contexts).toHaveLength(1)
  })

  it('builds contexts with the background git and serves diffs with the interactive one', async () => {
    const interactive = mockGitCli()
    const background = mockGitCli()
    const dir = tmpRepo()
    const app = express().use(createThreadGitRoutes(interactive, () => [dir], { contextGit: background }))
    await request(app).get('/api/threads/t1/git-context')
    expect(background.status).toHaveBeenCalledTimes(1)
    expect(interactive.status).not.toHaveBeenCalled()
    await request(app).get(`/api/threads/t1/diff?repo=${encodeURIComponent(dir)}&file=a.ts`)
    expect(interactive.branchDiff).toHaveBeenCalled()
    expect(background.branchDiff).not.toHaveBeenCalled()
  })

  it('lists a repo once when the resolver names it twice or through a symlink', async () => {
    const cli = mockGitCli()
    const dir = tmpRepo()
    const link = join(tmpRepo('links-'), 'alias')
    fs.symlinkSync(dir, link)
    const app = express().use(createThreadGitRoutes(cli, () => [dir, link, dir]))
    const res = await request(app).get('/api/threads/t1/git-context')
    expect(res.body.contexts.map((c: { repoRoot: string }) => c.repoRoot)).toEqual([dir])
    expect(cli.status).toHaveBeenCalledTimes(1)
  })

  it('skips repos no longer on disk, making no git calls for them', async () => {
    const cli = mockGitCli()
    const existing = tmpRepo()
    const app = express().use(createThreadGitRoutes(cli, () => ['/repo/gone-from-disk', existing], { contextTtlMs: 0 }))
    const res = await request(app).get('/api/threads/t1/git-context')
    expect(res.status).toBe(200)
    expect(res.body.contexts).toHaveLength(1)
    expect(res.body.contexts[0].repoRoot).toBe(existing)
    expect(cli.status).toHaveBeenCalledTimes(1)
    expect(cli.status).toHaveBeenCalledWith(existing)
  })
})

describe('GET /api/threads/:threadId/git-context', () => {
  it('returns empty contexts when thread has no repos', async () => {
    const app = makeApp(mockGitCli(), () => [])
    const res = await request(app).get('/api/threads/t1/git-context')
    expect(res.status).toBe(200)
    expect(res.body.contexts).toEqual([])
  })

  it('returns git context for a feature branch', async () => {
    const dir = tmpRepo('project-')
    const app = makeApp(mockGitCli(), () => [dir])
    const res = await request(app).get('/api/threads/t1/git-context')
    expect(res.status).toBe(200)
    expect(res.body.contexts).toHaveLength(1)

    const ctx = res.body.contexts[0]
    expect(ctx.repoRoot).toBe(dir)
    expect(ctx.repoName).toBe(dir.split('/').pop())
    expect(ctx.branch).toBe('feat-branch')
    expect(ctx.baseBranch).toBe('main')
    expect(ctx.aheadBy).toBe(5)
    expect(ctx.files).toHaveLength(2)
    expect(ctx.remote).toEqual({
      url: 'https://github.com/hexafield/sovereign',
      owner: 'hexafield',
      repo: 'sovereign'
    })
  })

  it('runs merge-base once per context, over the remote and the local base branch', async () => {
    const cli = mockGitCli()
    const dir = tmpRepo()
    await request(makeApp(cli, () => [dir])).get('/api/threads/t1/git-context')
    expect(cli.mergeBase).toHaveBeenCalledTimes(1)
    expect(cli.mergeBase).toHaveBeenCalledWith(dir, ['origin/main', 'main'])
    expect(cli.aheadCount).toHaveBeenCalledWith(dir, 'abc123')
    expect(cli.branchDiffStat).toHaveBeenCalledWith(dir, 'abc123')
  })

  it('falls back to the one base ref that exists', async () => {
    const mergeBase = vi.fn(async (_cwd: string, refs: string | string[]) =>
      Array.isArray(refs) && refs.length === 1 && refs[0] === 'main' ? 'def456' : null
    )
    const cli = mockGitCli({ mergeBase: mergeBase as GitCli['mergeBase'] })
    const dir = tmpRepo()
    const res = await request(makeApp(cli, () => [dir])).get('/api/threads/t1/git-context')
    expect(cli.branchDiffStat).toHaveBeenCalledWith(dir, 'def456')
    expect(res.body.contexts[0].aheadBy).toBe(5)
  })

  it('returns working-tree changes when on default branch', async () => {
    const cli = mockGitCli({
      status: vi.fn().mockResolvedValue({
        branch: 'main',
        ahead: 0,
        behind: 0,
        staged: [{ path: 'staged.ts', status: 'added' }],
        modified: [{ path: 'mod.ts', status: 'modified' }],
        untracked: []
      })
    })
    const app = makeApp(cli, () => [tmpRepo()])
    const res = await request(app).get('/api/threads/t1/git-context')

    const ctx = res.body.contexts[0]
    expect(ctx.branch).toBe('main')
    expect(ctx.files).toHaveLength(2)
    expect(ctx.files.map((f: any) => f.path).sort()).toEqual(['mod.ts', 'staged.ts'])
  })

  it('returns contexts for multiple repos', async () => {
    const a = tmpRepo('repo-a-')
    const b = tmpRepo('repo-b-')
    const app = makeApp(mockGitCli(), () => [a, b])
    const res = await request(app).get('/api/threads/t1/git-context')
    expect(res.status).toBe(200)
    expect(res.body.contexts).toHaveLength(2)
    expect(res.body.contexts[0].repoRoot).toBe(a)
    expect(res.body.contexts[1].repoRoot).toBe(b)
  })

  it('parses HTTPS remote URLs', async () => {
    const cli = mockGitCli({
      remoteUrl: vi.fn().mockResolvedValue('https://github.com/owner/repo.git')
    })
    const app = makeApp(cli, () => [tmpRepo()])
    const res = await request(app).get('/api/threads/t1/git-context')

    expect(res.body.contexts[0].remote).toEqual({
      url: 'https://github.com/owner/repo',
      owner: 'owner',
      repo: 'repo'
    })
  })

  it('handles missing remote gracefully', async () => {
    const cli = mockGitCli({ remoteUrl: vi.fn().mockResolvedValue(null) })
    const app = makeApp(cli, () => [tmpRepo()])
    const res = await request(app).get('/api/threads/t1/git-context')

    expect(res.body.contexts[0].remote).toBeUndefined()
  })

  it('skips repos that error and returns the rest', async () => {
    let callCount = 0
    const cli = mockGitCli({
      status: vi.fn().mockImplementation(() => {
        callCount++
        if (callCount === 1) throw new Error('permission denied')
        return Promise.resolve({
          branch: 'feat-branch',
          ahead: 0,
          behind: 0,
          staged: [],
          modified: [],
          untracked: []
        })
      })
    })
    const bad = tmpRepo('bad-')
    const good = tmpRepo('good-')
    const app = makeApp(cli, () => [bad, good])
    const res = await request(app).get('/api/threads/t1/git-context')
    expect(res.status).toBe(200)
    // First repo errored → null → filtered out; second repo succeeds
    expect(res.body.contexts).toHaveLength(1)
    expect(res.body.contexts[0].repoRoot).toBe(good)
  })
})

describe('GET /api/threads/:threadId/diff', () => {
  it('refuses a repo the thread does not own, running no git', async () => {
    const cli = mockGitCli()
    const app = makeApp(cli, () => ['/home/user/project'])
    const res = await request(app).get('/api/threads/t1/diff?repo=/etc')
    expect(res.status).toBe(403)
    const res2 = await request(app).get('/api/threads/t1/diff?repo=/home/user/project/../other')
    expect(res2.status).toBe(403)
    expect(cli.branchDiff).not.toHaveBeenCalled()
    expect(cli.status).not.toHaveBeenCalled()
  })

  it('refuses a commit that is not a hex hash, running no git', async () => {
    const cli = mockGitCli()
    const app = makeApp(cli, () => ['/home/user/project'])
    for (const commit of ['--output=/tmp/x', '-p', 'HEAD~1', 'abc 123']) {
      const res = await request(app).get('/api/threads/t1/diff').query({ repo: '/home/user/project', commit })
      expect(res.status).toBe(400)
    }
    expect(cli.commitDiff).not.toHaveBeenCalled()
  })

  it('returns 404 when thread has no repos', async () => {
    const app = makeApp(mockGitCli(), () => [])
    const res = await request(app).get('/api/threads/t1/diff')
    expect(res.status).toBe(404)
  })

  it('returns branch diff for a feature branch', async () => {
    const diffText = 'diff --git a/a.ts b/a.ts\n+added line'
    const cli = mockGitCli({ branchDiff: vi.fn().mockResolvedValue(diffText) })
    const app = makeApp(cli, () => ['/home/user/project'])
    const res = await request(app).get('/api/threads/t1/diff?repo=/home/user/project')
    expect(res.status).toBe(200)
    expect(res.body.diff).toBe(diffText)
  })

  it('returns file-scoped diff when file param given', async () => {
    const cli = mockGitCli({
      branchDiff: vi.fn().mockResolvedValue('single file diff')
    })
    const app = makeApp(cli, () => ['/home/user/project'])
    const res = await request(app).get('/api/threads/t1/diff?repo=/home/user/project&file=src/a.ts')
    expect(res.status).toBe(200)
    expect(cli.branchDiff).toHaveBeenCalledWith('/home/user/project', 'abc123', 'src/a.ts')
  })

  it('falls back to first repo when no repo param given', async () => {
    const cli = mockGitCli({
      branchDiff: vi.fn().mockResolvedValue('first repo diff')
    })
    const app = makeApp(cli, () => ['/repo-a', '/repo-b'])
    const res = await request(app).get('/api/threads/t1/diff')
    expect(res.status).toBe(200)
    expect(cli.branchDiff).toHaveBeenCalledWith('/repo-a', 'abc123', undefined)
  })

  it('returns uncommitted diff when commit=uncommitted', async () => {
    const uncommittedText = 'diff --git a/wip.ts b/wip.ts\n+work in progress'
    const cli = mockGitCli({
      uncommittedDiff: vi.fn().mockResolvedValue(uncommittedText)
    })
    const app = makeApp(cli, () => ['/home/user/project'])

    const res = await request(app).get('/api/threads/t1/diff?repo=/home/user/project&commit=uncommitted')
    expect(res.status).toBe(200)
    expect(res.body.diff).toBe(uncommittedText)
    expect(cli.uncommittedDiff).toHaveBeenCalledWith('/home/user/project', undefined)
    // Should NOT call commitDiff or branchDiff
    expect(cli.commitDiff).not.toHaveBeenCalled()
    expect(cli.branchDiff).not.toHaveBeenCalled()
  })

  it('returns uncommitted file diff when commit=uncommitted with file', async () => {
    const cli = mockGitCli({
      uncommittedDiff: vi.fn().mockResolvedValue('uncommitted file diff')
    })
    const app = makeApp(cli, () => ['/home/user/project'])

    const res = await request(app).get(
      '/api/threads/t1/diff?repo=/home/user/project&commit=uncommitted&file=src/wip.ts'
    )
    expect(res.status).toBe(200)
    expect(cli.uncommittedDiff).toHaveBeenCalledWith('/home/user/project', 'src/wip.ts')
  })

  it('returns commit-scoped diff when commit param given', async () => {
    const commitDiffText = 'diff --git a/file.ts b/file.ts\n+commit change'
    const cli = mockGitCli({
      commitDiff: vi.fn().mockResolvedValue(commitDiffText)
    })
    const app = makeApp(cli, () => ['/home/user/project'])

    // Commit diff — full
    const res = await request(app).get('/api/threads/t1/diff?repo=/home/user/project&commit=abc1234')
    expect(res.status).toBe(200)
    expect(res.body.diff).toBe(commitDiffText)
    expect(cli.commitDiff).toHaveBeenCalledWith('/home/user/project', 'abc1234', undefined)
  })

  it('returns commit-scoped file diff when commit + file params given', async () => {
    const cli = mockGitCli({
      commitDiff: vi.fn().mockResolvedValue('commit file diff')
    })
    const app = makeApp(cli, () => ['/home/user/project'])

    const res = await request(app).get('/api/threads/t1/diff?repo=/home/user/project&commit=abc1234&file=src/a.ts')
    expect(res.status).toBe(200)
    expect(cli.commitDiff).toHaveBeenCalledWith('/home/user/project', 'abc1234', 'src/a.ts')
    // Should NOT call branchDiff — commit param short-circuits
    expect(cli.branchDiff).not.toHaveBeenCalled()
  })

  it('runs merge-base once for a branch diff', async () => {
    const cli = mockGitCli()
    const res = await request(makeApp(cli, () => ['/home/user/project'])).get(
      '/api/threads/t1/diff?repo=/home/user/project&file=a.ts'
    )
    expect(res.status).toBe(200)
    expect(cli.mergeBase).toHaveBeenCalledTimes(1)
    expect(cli.branchDiff).toHaveBeenCalledWith('/home/user/project', 'abc123', 'a.ts')
  })

  it('falls back to working-tree diff on default branch', async () => {
    const cli = mockGitCli({
      status: vi.fn().mockResolvedValue({
        branch: 'main',
        ahead: 0,
        behind: 0,
        staged: [],
        modified: [],
        untracked: []
      }),
      branchDiff: vi.fn().mockResolvedValue('working tree diff'),
      diff: vi.fn().mockResolvedValue('file diff')
    })
    const app = makeApp(cli, () => ['/home/user/project'])

    // Full diff on default branch
    const res = await request(app).get('/api/threads/t1/diff?repo=/home/user/project')
    expect(res.status).toBe(200)
    expect(cli.branchDiff).toHaveBeenCalledWith('/home/user/project')

    // File-specific diff on default branch
    const res2 = await request(app).get('/api/threads/t1/diff?repo=/home/user/project&file=x.ts')
    expect(res2.status).toBe(200)
    expect(cli.diff).toHaveBeenCalledWith('/home/user/project', 'x.ts')
  })
})

describe('GitHub PR lookup', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('hits the GitHub API once per owner/repo/branch within five minutes', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        { number: 7, html_url: 'https://github.com/pr-owner-x/pr-repo-x/pull/7', state: 'open', title: 'x' }
      ]
    })
    vi.stubGlobal('fetch', fetchMock)

    // contextTtlMs 0 forces a fresh build per request; the PR lookup must still
    // be served from its own five-minute cache.
    const cli = mockGitCli({ remoteUrl: vi.fn().mockResolvedValue('git@github.com:pr-owner-x/pr-repo-x.git') })
    const dir = tmpRepo('pr-repo-')
    const app = express().use(createThreadGitRoutes(cli, () => [dir], { contextTtlMs: 0 }))

    await request(app).get('/api/threads/t1/git-context')
    await request(app).get('/api/threads/t1/git-context')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reads merged_at: a closed PR that was not merged is closed', async () => {
    const prs: Record<string, object> = {
      'closed-branch': { number: 8, html_url: 'u8', state: 'closed', merged_at: null, title: 'no' },
      'merged-branch': { number: 9, html_url: 'u9', state: 'closed', merged_at: '2026-11-01T00:00:00Z', title: 'yes' }
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        json: async () => [prs[decodeURIComponent(url).match(/:([\w-]+)&/)![1]]]
      }))
    )
    for (const [branch, state] of [
      ['closed-branch', 'closed'],
      ['merged-branch', 'merged']
    ]) {
      const cli = mockGitCli({
        remoteUrl: vi.fn().mockResolvedValue(`git@github.com:pr-owner-${branch}/repo.git`),
        status: vi
          .fn()
          .mockResolvedValue({ branch, ahead: 0, behind: 0, staged: [], modified: [], untracked: [], conflicted: [] })
      })
      const dir = tmpRepo()
      const res = await request(express().use(createThreadGitRoutes(cli, () => [dir]))).get(
        '/api/threads/t1/git-context'
      )
      expect(res.body.contexts[0].pr.state).toBe(state)
    }
  })
})

describe('git-context against real repos', () => {
  it('diffs a branch against its newest fork point when origin/main lags the local main', async () => {
    const { execFileSync } = await import('node:child_process')
    const { createGitCli } = await import('./git.js')
    const dir = tmpRepo('stale-origin-')
    const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
    g('init', '-q', '-b', 'main')
    g('config', 'user.email', 't@example.com')
    g('config', 'user.name', 'T')
    fs.writeFileSync(join(dir, 'a.txt'), Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n'))
    g('add', '.')
    g('commit', '-qm', 'base')
    g('update-ref', 'refs/remotes/origin/main', g('rev-parse', 'HEAD'))
    g('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    // Local main moves on without a push: it deletes most of a.txt.
    fs.writeFileSync(join(dir, 'a.txt'), 'line 0\n')
    g('commit', '-qam', 'main trims a.txt')
    g('checkout', '-qb', 'feat')
    fs.writeFileSync(join(dir, 'b.txt'), 'feature\n')
    g('add', '.')
    g('commit', '-qm', 'feature')

    const res = await request(express().use(createThreadGitRoutes(createGitCli(), () => [dir]))).get(
      '/api/threads/t1/git-context'
    )
    const ctx = res.body.contexts[0]
    expect(ctx.aheadBy).toBe(1)
    expect(ctx.files.map((f: { path: string }) => f.path)).toEqual(['b.txt'])
    expect(ctx.commits.map((c: { message: string }) => c.message)).toEqual(['feature'])

    const diff = await request(express().use(createThreadGitRoutes(createGitCli(), () => [dir]))).get(
      `/api/threads/t1/diff?repo=${encodeURIComponent(dir)}`
    )
    expect(diff.body.diff).toContain('+feature')
    expect(diff.body.diff).not.toContain('a.txt')
  })
})
