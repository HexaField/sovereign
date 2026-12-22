// A thread's review in a real repo: main with one commit ahead of the fork, feat-a (two commits, clean worktree),
// feat-b (a commit, a side branch merged in; dirty worktree) and a branch with no worktree.

import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runGit } from '@sovereign/primitives'
import { createScmRoutes } from './routes.js'
import { createScmService, GRAPH_BRANCHES_MAX, parseBranchSpecs, type ScmService } from './service.js'
import { checkoutIdOf, ScmError } from './types.js'
import { commitAll, g, initRepo, tempDir, write } from './test-repos.js'

let root: string
let repo: string
let wtA: string
let wtB: string
let fork: string
let scm: ScmService

beforeEach(() => {
  root = tempDir()
  repo = initRepo(path.join(root, 'app'))
  fork = g(repo, 'rev-parse', 'HEAD')
  g(repo, 'branch', 'feat-a')
  g(repo, 'branch', 'feat-b')
  g(repo, 'branch', 'side')
  g(repo, 'branch', 'lonely')
  write(repo, 'main.txt', 'main\n')
  commitAll(repo, 'main one')

  wtA = path.join(root, 'app-a')
  g(repo, 'worktree', 'add', '-q', wtA, 'feat-a')
  write(wtA, 'a1.txt', 'a1\n')
  commitAll(wtA, 'a one')
  write(wtA, 'a2.txt', 'a2\n')
  commitAll(wtA, 'a two')

  g(repo, 'checkout', '-q', 'side')
  write(repo, 's.txt', 's\n')
  commitAll(repo, 'side one')
  g(repo, 'checkout', '-q', 'main')

  wtB = path.join(root, 'app-b')
  g(repo, 'worktree', 'add', '-q', wtB, 'feat-b')
  write(wtB, 'b1.txt', 'b1\n')
  commitAll(wtB, 'b one')
  g(wtB, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
  write(wtB, 'b1.txt', 'b1\nchanged\n')
  write(wtB, 'new.txt', 'new\n')

  scm = createScmService({ threadRepos: () => undefined, orgProjects: () => undefined, roots: () => [] })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('review: a repo of branches', () => {
  it('lists the worktrees with their uncommitted files, and where each branch is', async () => {
    const res = await scm.review(repo, [
      { head: 'feat-a', base: 'main' },
      { head: 'feat-b', base: 'main' },
      { head: 'lonely', base: 'main' },
      { head: 'gone', base: 'main' }
    ])
    expect(res).toBeDefined()
    expect(res!.checkout).toBe(checkoutIdOf(repo))
    expect(res!.worktrees.map((w) => [w.path, w.branch, w.isMain, w.uncommitted])).toEqual([
      [repo, 'main', true, 0],
      [wtA, 'feat-a', false, 0],
      [wtB, 'feat-b', false, 2]
    ])
    const [a, b, lonely, gone] = res!.branches
    expect(a).toMatchObject({ tip: g(wtA, 'rev-parse', 'HEAD'), mergeBase: fork, ahead: 2, behind: 1 })
    expect(a.worktree).toBe(checkoutIdOf(wtA))
    // feat-b: its commit, the side commit and the merge commit
    expect(b).toMatchObject({ tip: g(wtB, 'rev-parse', 'HEAD'), ahead: 3, behind: 1, worktree: checkoutIdOf(wtB) })
    // No worktree: still answered
    expect(lonely).toMatchObject({ tip: fork, ahead: 0, behind: 1, worktree: null, remoteOnly: false })
    expect(gone).toMatchObject({ tip: null, mergeBase: null, ahead: 0, behind: 0, worktree: null })
  })

  it('resolves every branch with one git call, then two per branch that exists', async () => {
    const calls: string[] = []
    const counted = createScmService({
      threadRepos: () => undefined,
      orgProjects: () => undefined,
      roots: () => [],
      git: (cwd, args, opts) => {
        calls.push(args.find((a) => !a.startsWith('-')) ?? '')
        return runGit(cwd, args, opts)
      }
    })
    const specs = ['feat-a', 'feat-b', 'lonely', 'gone'].map((head) => ({ head, base: 'main' }))
    await counted.review(repo, specs)
    const perBranch = calls.filter((c) => c !== 'worktree' && c !== 'rev-parse' && c !== 'status')
    // for-each-ref once; merge-base and rev-list for the three branches that exist; nothing for `gone`
    expect(perBranch.sort()).toEqual(['for-each-ref', ...Array(3).fill('merge-base'), ...Array(3).fill('rev-list')])
  })

  it('lists and status-checks only the main checkout and the worktrees that hold an asked branch', async () => {
    const wtC = path.join(root, 'app-c')
    g(repo, 'worktree', 'add', '-q', '-b', 'unrelated', wtC, 'main')
    write(wtC, 'dirty.txt', 'x\n')
    // Break the unrelated worktree's status: a listed one would be asked and fail or count; an unlisted one is not
    const res = await scm.review(repo, [{ head: 'feat-a', base: 'main' }])
    expect(res!.worktrees.map((w) => [w.branch, w.uncommitted])).toEqual([
      ['main', 0],
      ['feat-a', 0]
    ])
    // feat-b holds a dirty worktree, asked for: counted
    const both = await scm.review(repo, [{ head: 'feat-b', base: 'main' }])
    expect(both!.worktrees.map((w) => [w.branch, w.uncommitted])).toEqual([
      ['main', 0],
      ['feat-b', 2]
    ])
    // The unrelated worktree was never issued, so its id does not resolve
    const app = express()
    app.use('/api/scm', createScmRoutes(scm))
    expect((await request(app).get(`/api/scm/${checkoutIdOf(wtC)}/changes`)).status).toBe(404)
  })

  describe('repeat reads', () => {
    const specs = ['feat-a', 'feat-b', 'lonely'].map((head) => ({ head, base: 'main' }))
    function counting() {
      const calls: string[] = []
      const service = createScmService({
        threadRepos: () => undefined,
        orgProjects: () => undefined,
        roots: () => [],
        git: (cwd, args, opts) => {
          calls.push(args.find((a) => !a.startsWith('-')) ?? '')
          return runGit(cwd, args, opts)
        }
      })
      return { calls, service }
    }

    it('a second review of unchanged refs makes no merge-base or rev-list call', async () => {
      const { calls, service } = counting()
      const first = await service.review(repo, specs)
      calls.length = 0
      const second = await service.review(repo, specs)
      expect(second!.branches).toEqual(first!.branches)
      expect(calls.filter((c) => c === 'merge-base' || c === 'rev-list')).toEqual([])
    })

    it('after a commit on one branch, only that branch is recomputed', async () => {
      const { calls, service } = counting()
      await service.review(repo, specs)
      write(wtA, 'a3.txt', 'a3\n')
      commitAll(wtA, 'a three')
      calls.length = 0
      const again = await service.review(repo, specs)
      expect(calls.filter((c) => c === 'merge-base')).toHaveLength(1)
      expect(calls.filter((c) => c === 'rev-list')).toHaveLength(1)
      expect(again!.branches[0]).toMatchObject({ ahead: 3, behind: 1 })
      expect(again!.branches[1]).toMatchObject({ ahead: 3, behind: 1 })
    })

    it('a second graph with unchanged tips makes no log call, and a commit shows up', async () => {
      const { calls, service } = counting()
      await service.review(repo, specs)
      const id = checkoutIdOf(repo)
      const first = await service.graph(id, ['feat-a:main', 'feat-b:main'])
      calls.length = 0
      const second = await service.graph(id, ['feat-a:main', 'feat-b:main'])
      expect(calls.filter((c) => c === 'log')).toEqual([])
      expect(second).toEqual(first)
      write(wtA, 'a3.txt', 'a3\n')
      commitAll(wtA, 'a three')
      calls.length = 0
      const third = await service.graph(id, ['feat-a:main', 'feat-b:main'])
      expect(calls.filter((c) => c === 'log')).toHaveLength(1)
      expect(third.commits.map((c) => c.subject)).toContain('a three')
      expect(second.commits.map((c) => c.subject)).not.toContain('a three')
    })
  })

  it('graphs 60 branches in one call and refuses more than the cap', async () => {
    for (let i = 0; i < 60; i++) g(repo, 'branch', `pr/${i}`, i % 2 ? 'feat-a' : 'feat-b')
    const id = checkoutIdOf(repo)
    await scm.review(repo, [])
    const specs = Array.from({ length: 60 }, (_, i) => `pr/${i}:main`)
    const graph = await scm.graph(id, specs)
    expect(graph.commits.length).toBeGreaterThan(0)
    expect(graph.commits.flatMap((c) => c.refs.map((r) => r.name))).toContain('pr/59')
    const many = Array.from({ length: GRAPH_BRANCHES_MAX + 1 }, (_, i) => `pr/${i}:main`)
    await expect(scm.graph(id, many)).rejects.toThrow(`at most ${GRAPH_BRANCHES_MAX} branches`)
    expect(() => parseBranchSpecs(many.slice(0, GRAPH_BRANCHES_MAX))).not.toThrow()
  })

  it('answers undefined for a path that is not a repo', async () => {
    expect(await scm.review(path.join(root, 'nowhere'), [])).toBeUndefined()
    expect(await scm.review(root, [])).toBeUndefined()
  })

  it('takes a branch that only exists on origin', async () => {
    const remote = path.join(root, 'origin.git')
    g(root, 'init', '-q', '--bare', '-b', 'main', remote)
    g(repo, 'remote', 'add', 'origin', remote)
    g(repo, 'push', '-q', 'origin', 'main', 'feat-a:remote-only')
    g(repo, 'fetch', '-q', 'origin')
    const res = await scm.review(repo, [{ head: 'remote-only', base: 'main' }])
    expect(res!.branches[0]).toMatchObject({ remoteOnly: true, tip: g(wtA, 'rev-parse', 'HEAD'), ahead: 2, behind: 1 })
  })

  it('graphs each branch back to its merge base, with the refs and the worktrees', async () => {
    const id = checkoutIdOf(repo)
    await scm.review(repo, [])
    const graph = await scm.graph(id, ['feat-a:main', 'feat-b:main'])
    expect(graph.truncated).toBe(false)
    expect(graph.commits.map((c) => c.subject).sort()).toEqual(
      ['a one', 'a two', 'b one', 'init', 'merge side', 'side one'].sort()
    )
    const by = Object.fromEntries(graph.commits.map((c) => [c.subject, c]))
    // Children come before their parents
    const order = graph.commits.map((c) => c.sha)
    for (const c of graph.commits)
      for (const p of c.parents) expect(order.indexOf(c.sha)).toBeLessThan(order.indexOf(p))
    expect(by['merge side'].parents).toHaveLength(2)
    expect(by['a two'].parents).toEqual([by['a one'].sha])
    expect(by['a one'].parents).toEqual([fork])
    expect(by['a two'].refs).toEqual([{ name: 'feat-a', kind: 'branch', worktree: checkoutIdOf(wtA) }])
    expect(by['merge side'].refs).toEqual([{ name: 'feat-b', kind: 'branch', worktree: checkoutIdOf(wtB) }])
    expect(by.init.refs.map((r) => r.name)).toEqual(['lonely'])
    expect(by.init.parents).toEqual([])
    expect(by['a two']).toMatchObject({ author: 'Alex' })
    expect(Number.isNaN(Date.parse(by['a two'].date))).toBe(false)
  })

  it('follows a branch tip that is an ancestor of another', async () => {
    await scm.review(repo, [])
    g(repo, 'branch', 'feat-a-early', g(wtA, 'rev-parse', 'HEAD~1'))
    const graph = await scm.graph(checkoutIdOf(repo), ['feat-a:main', 'feat-a-early:main'])
    expect(graph.commits.map((c) => c.subject)).toEqual(['a two', 'a one', 'init'])
    expect(graph.commits[1].refs.map((r) => r.name)).toEqual(['feat-a-early'])
  })

  it('stops at the cap and says so', async () => {
    await scm.review(repo, [])
    const graph = await scm.graph(checkoutIdOf(repo), ['feat-a:main'], 2)
    expect(graph.commits.map((c) => c.subject)).toEqual(['a two', 'a one'])
    expect(graph.truncated).toBe(true)
  })

  it('answers no commits when no branch exists', async () => {
    await scm.review(repo, [])
    const graph = await scm.graph(checkoutIdOf(repo), ['gone:main'])
    expect(graph).toEqual({ checkout: checkoutIdOf(repo), commits: [], truncated: false })
  })

  it('lists a commit’s files and one uncommitted file through the changes routes', async () => {
    const app = express()
    app.use('/api/scm', createScmRoutes(scm))
    await scm.review(repo, [
      { head: 'feat-a', base: 'main' },
      { head: 'feat-b', base: 'main' }
    ])
    const tip = g(wtA, 'rev-parse', 'HEAD')
    const files = await request(app)
      .get(`/api/scm/${checkoutIdOf(repo)}/changes`)
      .query({ against: `commit:${tip}` })
    expect(files.status).toBe(200)
    expect(files.body.changes.map((c: { path: string }) => c.path)).toEqual(['a2.txt'])
    const dirty = await request(app)
      .get(`/api/scm/${checkoutIdOf(wtB)}/changes`)
      .query({ against: 'uncommitted' })
    expect(dirty.body.changes.map((c: { path: string }) => c.path).sort()).toEqual(['b1.txt', 'new.txt'])
    const diff = await request(app)
      .get(`/api/scm/${checkoutIdOf(wtB)}/diff`)
      .query({ against: 'uncommitted', file: 'b1.txt' })
    expect(diff.body.hunks[0].lines).toEqual([' b1', '+changed'])
  })

  it('GET /:checkout/graph answers the graph and refuses bad branches', async () => {
    const app = express()
    app.use('/api/scm', createScmRoutes(scm))
    await scm.review(repo, [])
    const id = checkoutIdOf(repo)
    const ok = await request(app).get(`/api/scm/${id}/graph?branch=feat-a:main&branch=feat-b:main`)
    expect(ok.status).toBe(200)
    expect(ok.body.commits).toHaveLength(6)
    expect((await request(app).get(`/api/scm/${id}/graph`)).status).toBe(400)
    expect((await request(app).get(`/api/scm/${id}/graph?branch=feat-a`)).status).toBe(400)
    expect((await request(app).get(`/api/scm/${id}/graph?branch[x]=1`)).status).toBe(400)
    expect((await request(app).get(`/api/scm/nope/graph?branch=a:b`)).status).toBe(404)
  })
})

describe('parseBranchSpecs', () => {
  it('reads head:base once or repeated, and refuses anything else', () => {
    expect(parseBranchSpecs('a/b:main')).toEqual([{ head: 'a/b', base: 'main' }])
    expect(parseBranchSpecs(['a:b', 'c:d'])).toHaveLength(2)
    for (const bad of [undefined, [], 'a', 'a:', ':b', 'a:b:c', [1]]) {
      expect(() => parseBranchSpecs(bad)).toThrow(ScmError)
    }
  })
})
