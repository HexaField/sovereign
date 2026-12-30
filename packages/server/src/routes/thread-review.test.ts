// The thread review route over a real repo: two PR branches (one in a dirty worktree), one without a worktree, and
// a PR whose repo has no checkout.

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Change, Review } from '@sovereign/core'
import { createScmService } from '@sovereign/git'
import type { OwnedItem } from '@sovereign/tasks'
import { createThreadReviewRoutes, reviewVerdict } from './thread-review.js'

const g = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Alex',
      GIT_AUTHOR_EMAIL: 'alex@example.test',
      GIT_COMMITTER_NAME: 'Alex',
      GIT_COMMITTER_EMAIL: 'alex@example.test'
    }
  }).trim()

const item = (number: number, repo: string, extra: Partial<OwnedItem> = {}): OwnedItem => ({
  taskId: `task://t${number}`,
  kind: 'pr',
  repo,
  number,
  title: `PR ${number}`,
  url: `https://github.com/${repo}/pull/${number}`,
  state: 'open',
  taskState: 'in_progress',
  transientState: null,
  events: [],
  ...extra
})

const change = (repo: string, number: number, head: string): Change =>
  ({
    ref: { forge: 'github', host: 'github.com', repo, kind: 'change', id: String(number) },
    head: { branch: head, sha: 'x' },
    base: { branch: 'main' }
  }) as Change

let root: string
let repo: string

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'thread-review-')))
  repo = path.join(root, 'app')
  fs.mkdirSync(repo)
  g(repo, 'init', '-q', '-b', 'main')
  g(repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
  g(repo, 'add', '.')
  g(repo, 'commit', '-q', '-m', 'init')
  g(repo, 'branch', 'feat-a')
  g(repo, 'branch', 'feat-b')
  const wt = path.join(root, 'app-a')
  g(repo, 'worktree', 'add', '-q', wt, 'feat-a')
  fs.writeFileSync(path.join(wt, 'dirty.txt'), 'x\n')
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function app() {
  const a = express()
  const changes = new Map([
    ['acme/app#1', change('acme/app', 1, 'feat-a')],
    ['acme/app#2', { ...change('acme/app', 2, 'feat-b'), title: 'Hold stock' }]
  ])
  a.use(
    createThreadReviewRoutes({
      ownership: {
        listOwned: async () => [
          item(1, 'acme/app', { checks: 'passing' }),
          item(2, 'acme/app'),
          item(3, 'acme/elsewhere'),
          item(4, 'acme/app', { kind: 'issue' })
        ]
      },
      membraneOf: async (taskId) => (taskId === 'task://t1' ? 'm1' : null),
      changeOf: (r, n) => changes.get(`${r}#${n}`),
      checkoutPaths: () => [repo],
      scm: createScmService({ threadRepos: () => undefined, orgProjects: () => undefined, roots: () => [] })
    })
  )
  return a
}

describe('GET /api/threads/:id/review', () => {
  it('lists the PRs by repo with branch, worktree and counts, and keeps those without a worktree or checkout', async () => {
    const res = await request(app()).get('/api/threads/th/review')
    expect(res.status).toBe(200)
    expect(res.body.repos.map((r: { repo: string }) => r.repo)).toEqual(['acme/app', 'acme/elsewhere'])
    const [appRepo, other] = res.body.repos
    expect(appRepo.checkout.path).toBe(repo)
    expect(appRepo.worktrees).toHaveLength(2)
    expect(appRepo.prs.map((p: { number: number; kind: string }) => [p.number, p.kind])).toEqual([
      [1, 'pr'],
      [2, 'pr'],
      [4, 'issue']
    ])
    const [one, two, issue] = appRepo.prs
    // An issue has no branch or worktree
    expect(issue).toMatchObject({ title: 'PR 4', head: null, branch: null, worktree: null })
    expect(one).toMatchObject({
      taskId: 'task://t1',
      title: 'PR 1',
      checks: 'passing',
      head: 'feat-a',
      base: 'main',
      nodeId: 'github:github.com/acme/app#1',
      membrane: 'm1'
    })
    expect(one.worktree).toMatchObject({ path: path.join(root, 'app-a'), branch: 'feat-a', uncommitted: 1 })
    expect(one.branch).toMatchObject({ ahead: 0, behind: 0 })
    // The cached change's title wins over the task name
    expect(two).toMatchObject({ title: 'Hold stock', head: 'feat-b', worktree: null, membrane: null })
    expect(two.branch.worktree).toBeNull()
    // No local checkout of the repo, and no cached change either
    expect(other.checkout).toBeNull()
    expect(other.prs).toEqual([
      expect.objectContaining({ number: 3, head: null, base: null, nodeId: null, branch: null, worktree: null })
    ])
  })

  it('lists and status-checks only the main checkout and the worktrees that hold a PR head branch', async () => {
    // Worktrees of branches no PR of the thread has: dirty, but never looked at
    for (let i = 0; i < 5; i++) {
      const wt = path.join(root, `unrelated-${i}`)
      g(repo, 'worktree', 'add', '-q', '-b', `other-${i}`, wt, 'main')
      fs.writeFileSync(path.join(wt, 'dirty.txt'), 'x\n')
    }
    const res = await request(app()).get('/api/threads/th/review')
    expect(res.status).toBe(200)
    const appRepo = res.body.repos[0]
    expect(appRepo.worktrees.map((w: { branch: string }) => w.branch)).toEqual(['main', 'feat-a'])
    expect(appRepo.prs[0].worktree).toMatchObject({ branch: 'feat-a', uncommitted: 1 })
  })
})

describe('reviewVerdict', () => {
  const r = (state: Review['state'], login = 'sam'): Review => ({ login, state })
  it('is null with no review that counts', () => {
    expect(reviewVerdict(undefined)).toBeNull()
    expect(reviewVerdict([])).toBeNull()
    expect(reviewVerdict([r('commented'), r('dismissed')])).toBeNull()
  })
  it('ranks a change request over a pending ask over an approval', () => {
    expect(reviewVerdict([r('approved'), r('changes_requested', 'kim')])).toBe('changes_requested')
    expect(reviewVerdict([r('approved'), r('requested', 'kim')])).toBe('pending')
    expect(reviewVerdict([r('approved'), r('commented', 'kim')])).toBe('approved')
  })
})

describe('GET /api/threads/:id/review: what the cached change adds', () => {
  function appWith(c: Partial<Change>, owned: Partial<OwnedItem> = {}) {
    const a = express()
    a.use(
      createThreadReviewRoutes({
        ownership: { listOwned: async () => [item(1, 'acme/app', owned)] },
        membraneOf: async () => null,
        changeOf: () => ({ ...change('acme/app', 1, 'feat-a'), ...c }) as Change,
        checkoutPaths: () => [repo],
        scm: createScmService({ threadRepos: () => undefined, orgProjects: () => undefined, roots: () => [] })
      })
    )
    return a
  }

  it('carries updatedAt, mergeable and the review verdict', async () => {
    const res = await request(
      appWith({
        updatedAt: '2026-12-20T10:00:00.000Z',
        mergeable: false,
        reviewers: [{ login: 'sam', state: 'changes_requested' }]
      })
    ).get('/api/threads/th/review')
    expect(res.body.repos[0].prs[0]).toMatchObject({
      updatedAt: '2026-12-20T10:00:00.000Z',
      mergeable: false,
      reviewState: 'changes_requested'
    })
  })

  it('reports unknowns as null', async () => {
    const res = await request(appWith({})).get('/api/threads/th/review')
    expect(res.body.repos[0].prs[0]).toMatchObject({ updatedAt: null, mergeable: null, reviewState: null })
  })

  it('prefers the cached change state to the ownership state, and keeps the ownership state without a change', async () => {
    const merged = await request(appWith({ state: 'merged' }, { state: 'open' })).get('/api/threads/th/review')
    expect(merged.body.repos[0].prs[0].state).toBe('merged')
    const a = express()
    a.use(
      createThreadReviewRoutes({
        ownership: { listOwned: async () => [item(1, 'acme/app', { state: 'draft' })] },
        membraneOf: async () => null,
        changeOf: () => undefined,
        checkoutPaths: () => [repo],
        scm: createScmService({ threadRepos: () => undefined, orgProjects: () => undefined, roots: () => [] })
      })
    )
    const none = await request(a).get('/api/threads/th/review')
    expect(none.body.repos[0].prs[0].state).toBe('draft')
  })
})

describe('GET /api/threads/:id/review: the Work view fields', () => {
  it('asks for the finished items too, and carries status line, comments, times and issues', async () => {
    const asked: unknown[] = []
    const a = express()
    a.use(
      createThreadReviewRoutes({
        ownership: {
          listOwned: async (_thread, opts) => {
            asked.push(opts)
            return [
              item(1, 'acme/app', { transientState: 'Rebasing', comments: 3, review: 'review_required' }),
              item(9, 'acme/notes', { kind: 'issue', title: 'acme/notes#9: Old name', state: 'closed' })
            ]
          }
        },
        membraneOf: async () => 'm1',
        changeOf: () => undefined,
        issueOf: (r, n) =>
          r === 'acme/notes' && n === 9
            ? ({
                ref: { forge: 'github', host: 'github.com', repo: r, kind: 'issue', id: '9' },
                title: 'Spell the name',
                updatedAt: '2026-12-01T00:00:00.000Z'
              } as any)
            : undefined,
        activity: (_r, n) =>
          n === 1
            ? { updatedAt: '2026-12-02T00:00:00.000Z', ownActivityAt: '2026-12-01T12:00:00.000Z', mergeable: false }
            : undefined,
        checkoutPaths: () => [repo],
        scm: createScmService({ threadRepos: () => undefined, orgProjects: () => undefined, roots: () => [] })
      })
    )
    const res = await request(a).get('/api/threads/th/review')
    expect(res.status).toBe(200)
    expect(asked).toEqual([{ done: true }])
    const [appRepo, notes] = res.body.repos
    expect(appRepo.prs[0]).toMatchObject({
      kind: 'pr',
      transientState: 'Rebasing',
      comments: 3,
      // No cached change: the sync's activity and the poll's review decision stand in
      updatedAt: '2026-12-02T00:00:00.000Z',
      ownActivityAt: '2026-12-01T12:00:00.000Z',
      mergeable: false,
      reviewState: 'pending'
    })
    // A repo of issues only: no checkout read, the cached issue's title and time
    expect(notes.checkout).toBeNull()
    expect(notes.prs[0]).toMatchObject({
      kind: 'issue',
      state: 'closed',
      title: 'Spell the name',
      updatedAt: '2026-12-01T00:00:00.000Z',
      ownActivityAt: null,
      comments: null,
      transientState: null,
      nodeId: 'github:github.com/acme/notes#9',
      membrane: 'm1'
    })
  })
})
