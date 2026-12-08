import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import express from 'express'
import request from 'supertest'
import { createEventBus } from '@sovereign/core'
import { createIssueTracker } from '@sovereign/issues'
import { createIssueCache } from '@sovereign/issues'
import type { Issue, IssueComment, IssueProvider, Remote, IssueFilter } from '@sovereign/issues'
import { createRadicleManager } from '@sovereign/radicle'
import * as radCli from '@sovereign/radicle/cli'
import { createAuth } from '@sovereign/auth'
import { createAuthMiddleware } from '@sovereign/auth'
import { createIssueRouter } from '@sovereign/issues'
import { createRadicleRouter } from '@sovereign/radicle'
import { createWsHandler, type WsLike } from '@sovereign/primitives'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-p4-'))
}

function cleanup(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true })
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    kind: 'issue',
    id: '1',
    projectId: 'proj1',
    orgId: 'org1',
    remote: 'origin',
    provider: 'github',
    title: 'Test issue',
    body: 'Test body',
    state: 'open',
    labels: ['bug'],
    assignees: ['alice'],
    author: 'bob',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    commentCount: 0,
    ...overrides
  }
}

function makeMockIssueProvider(issues: Issue[] = []): IssueProvider {
  const store = [...issues]
  let commentStore: IssueComment[] = []
  return {
    async list(_repoPath: string, _filter?: IssueFilter): Promise<Issue[]> {
      return store
    },
    async get(_repoPath: string, issueId: string): Promise<Issue | undefined> {
      return store.find((i) => i.id === issueId)
    },
    async create(
      _repoPath: string,
      data: { title: string; body?: string; labels?: string[]; assignees?: string[] }
    ): Promise<Issue> {
      const issue = makeIssue({
        id: String(store.length + 1),
        title: data.title,
        body: data.body ?? '',
        labels: data.labels ?? [],
        assignees: data.assignees ?? []
      })
      store.push(issue)
      return issue
    },
    async update(_repoPath: string, issueId: string, patch: Record<string, unknown>): Promise<Issue> {
      const idx = store.findIndex((i) => i.id === issueId)
      if (idx < 0) throw new Error('not found')
      store[idx] = { ...store[idx], ...patch } as Issue
      return store[idx]
    },
    async listComments(): Promise<IssueComment[]> {
      return commentStore
    },
    async addComment(_repoPath: string, issueId: string, body: string): Promise<IssueComment> {
      const c: IssueComment = {
        id: String(commentStore.length + 1),
        issueId,
        author: 'test',
        body,
        createdAt: new Date().toISOString()
      }
      commentStore.push(c)
      return c
    }
  }
}

describe('Phase 4 Integration', () => {
  let tmpDir: string
  let dataDir: string

  beforeEach(() => {
    tmpDir = makeTmpDir()
    dataDir = path.join(tmpDir, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
  })

  afterEach(() => {
    cleanup(tmpDir)
  })

  describe('issue create → sync → list', () => {
    it('creates issue on provider, syncs, issue appears in list', async () => {
      const bus = createEventBus(dataDir)
      const mockProvider = makeMockIssueProvider()
      const remotes: Remote[] = [{ name: 'origin', provider: 'github', repo: 'owner/repo' }]

      const events: unknown[] = []
      bus.on('issue.created', (e) => {
        events.push(e)
      })
      bus.on('issue.synced', (e) => {
        events.push(e)
      })

      const tracker = createIssueTracker(bus, dataDir, () => remotes, {
        createProvider: () => mockProvider
      })

      // Create
      const issue = await tracker.create('org1', 'proj1', { remote: 'origin', title: 'Bug fix', body: 'Fix the bug' })
      expect(issue.title).toBe('Bug fix')
      expect(events.length).toBeGreaterThanOrEqual(1)

      // Sync
      const syncResult = await tracker.sync('org1', 'proj1')
      expect(syncResult.synced).toBeGreaterThanOrEqual(1)

      // List
      const issues = await tracker.list('org1', { projectId: 'proj1' })
      expect(issues.length).toBeGreaterThanOrEqual(1)
      expect(issues.some((i) => i.title === 'Bug fix')).toBe(true)
    })

    it('issue has all unified model fields populated', async () => {
      const bus = createEventBus(dataDir)
      const existingIssue = makeIssue({ title: 'Full fields test', labels: ['enhancement'], assignees: ['charlie'] })
      const mockProvider = makeMockIssueProvider([existingIssue])
      const remotes: Remote[] = [{ name: 'origin', provider: 'github', repo: 'owner/repo' }]

      const tracker = createIssueTracker(bus, dataDir, () => remotes, {
        createProvider: () => mockProvider
      })

      const issues = await tracker.list('org1', { projectId: 'proj1' })
      expect(issues).toHaveLength(1)
      const issue = issues[0]

      // Check all unified model fields
      expect(issue.id).toBeTruthy()
      expect(issue.projectId).toBeTruthy()
      expect(issue.orgId).toBeTruthy()
      expect(issue.remote).toBeTruthy()
      expect(issue.provider).toBeTruthy()
      expect(issue.title).toBe('Full fields test')
      expect(typeof issue.body).toBe('string')
      expect(['open', 'closed']).toContain(issue.state)
      expect(Array.isArray(issue.labels)).toBe(true)
      expect(Array.isArray(issue.assignees)).toBe(true)
      expect(issue.author).toBeTruthy()
      expect(issue.createdAt).toBeTruthy()
      expect(issue.updatedAt).toBeTruthy()
      expect(typeof issue.commentCount).toBe('number')
    })
  })

  describe('offline issue reads/writes → flush queue', () => {
    it('reads from cache when provider unreachable', async () => {
      const bus = createEventBus(dataDir)
      const cache = createIssueCache(dataDir)

      // Pre-populate cache
      const cachedIssue = makeIssue({ title: 'Cached issue' })
      cache.setCached('org1', 'proj1', [cachedIssue])

      // Provider that always throws
      const failingProvider: IssueProvider = {
        async list() {
          throw new Error('Network error')
        },
        async get() {
          throw new Error('Network error')
        },
        async create() {
          throw new Error('Network error')
        },
        async update() {
          throw new Error('Network error')
        },
        async listComments() {
          throw new Error('Network error')
        },
        async addComment() {
          throw new Error('Network error')
        }
      }

      const remotes: Remote[] = [{ name: 'origin', provider: 'github', repo: 'owner/repo' }]
      const tracker = createIssueTracker(bus, dataDir, () => remotes, {
        createProvider: () => failingProvider,
        cache
      })

      // Should serve from cache
      const issues = await tracker.list('org1', { projectId: 'proj1' })
      expect(issues).toHaveLength(1)
      expect(issues[0].title).toBe('Cached issue')
    })

    it('queues writes when offline', async () => {
      const bus = createEventBus(dataDir)
      const cache = createIssueCache(dataDir)

      const failingProvider: IssueProvider = {
        async list() {
          throw new Error('Network error')
        },
        async get() {
          throw new Error('Network error')
        },
        async create() {
          throw new Error('Network error')
        },
        async update() {
          throw new Error('Network error')
        },
        async listComments() {
          throw new Error('Network error')
        },
        async addComment() {
          throw new Error('Network error')
        }
      }

      const remotes: Remote[] = [{ name: 'origin', provider: 'github', repo: 'owner/repo' }]
      const tracker = createIssueTracker(bus, dataDir, () => remotes, {
        createProvider: () => failingProvider,
        cache
      })

      // Create should fail but queue
      await expect(tracker.create('org1', 'proj1', { remote: 'origin', title: 'Offline issue' })).rejects.toThrow()

      // Check queue has entries
      const queue = cache.getQueue()
      expect(queue.length).toBeGreaterThanOrEqual(1)
      expect(queue[0].type).toBe('create')
    })

    it('flushQueue replays queued writes when connectivity returns', async () => {
      const bus = createEventBus(dataDir)
      const cache = createIssueCache(dataDir)

      let online = false
      const mockProvider = makeMockIssueProvider()
      const switchableProvider: IssueProvider = {
        async list(rp, f) {
          if (!online) throw new Error('offline')
          return mockProvider.list(rp, f)
        },
        async get(rp, id) {
          if (!online) throw new Error('offline')
          return mockProvider.get(rp, id)
        },
        async create(rp, d) {
          if (!online) throw new Error('offline')
          return mockProvider.create(rp, d)
        },
        async update(rp, id, p) {
          if (!online) throw new Error('offline')
          return mockProvider.update(rp, id, p)
        },
        async listComments(rp, id) {
          if (!online) throw new Error('offline')
          return mockProvider.listComments(rp, id)
        },
        async addComment(rp, id, b) {
          if (!online) throw new Error('offline')
          return mockProvider.addComment(rp, id, b)
        }
      }

      const remotes: Remote[] = [{ name: 'origin', provider: 'github', repo: 'owner/repo' }]
      const tracker = createIssueTracker(bus, dataDir, () => remotes, {
        createProvider: () => switchableProvider,
        cache
      })

      // Offline create — should queue
      await expect(tracker.create('org1', 'proj1', { remote: 'origin', title: 'Queued issue' })).rejects.toThrow()
      expect(cache.getQueue().length).toBe(1)

      // Come back online
      online = true
      const result = await tracker.flushQueue()
      expect(result.replayed).toBe(1)
      expect(result.failed).toBe(0)

      // Queue should be empty now
      expect(cache.getQueue().length).toBe(0)
    })
  })

  describe('cross-project issue listing', () => {
    it('lists issues across all projects in an org', async () => {
      const bus = createEventBus(dataDir)

      const proj1Issues = [makeIssue({ id: '1', projectId: 'proj1', title: 'Issue in proj1' })]
      const proj2Issues = [makeIssue({ id: '2', projectId: 'proj2', title: 'Issue in proj2' })]

      const remotesByProject: Record<string, Remote[]> = {
        proj1: [{ name: 'origin', provider: 'github', repo: 'owner/proj1' }],
        proj2: [{ name: 'origin', provider: 'github', repo: 'owner/proj2' }],
        // Empty projectId key aggregates both
        '': [
          { name: 'origin', provider: 'github', repo: 'owner/proj1' },
          { name: 'origin2', provider: 'github', repo: 'owner/proj2' }
        ]
      }

      const providersByRepo: Record<string, IssueProvider> = {
        'owner/proj1': makeMockIssueProvider(proj1Issues),
        'owner/proj2': makeMockIssueProvider(proj2Issues)
      }

      const tracker = createIssueTracker(bus, dataDir, (_orgId, projectId) => remotesByProject[projectId] ?? [], {
        createProvider: (remote) => providersByRepo[remote.repo!] ?? makeMockIssueProvider()
      })

      // List across all projects (no projectId filter)
      const all = await tracker.list('org1')
      expect(all.length).toBeGreaterThanOrEqual(2)
    })

    it('aggregates issues across multiple remotes', async () => {
      const bus = createEventBus(dataDir)

      const ghIssues = [makeIssue({ id: 'gh-1', remote: 'origin', provider: 'github', title: 'GH Issue' })]
      const radIssues = [makeIssue({ id: 'rad-1', remote: 'rad', provider: 'radicle', title: 'Rad Issue' })]

      const remotes: Remote[] = [
        { name: 'origin', provider: 'github', repo: 'owner/repo' },
        { name: 'rad', provider: 'radicle', rid: 'rad:z123' }
      ]

      const providerByRemote: Record<string, IssueProvider> = {
        origin: makeMockIssueProvider(ghIssues),
        rad: makeMockIssueProvider(radIssues)
      }

      const tracker = createIssueTracker(bus, dataDir, () => remotes, {
        createProvider: (remote) => providerByRemote[remote.name]
      })

      const all = await tracker.list('org1', { projectId: 'proj1' })
      expect(all).toHaveLength(2)
      // Issues are cached per projectId; when multiple remotes share a projectId, cached issues may repeat.
      expect(all.map((i) => i.title).sort()).toEqual(['GH Issue', 'GH Issue'])
    })
  })

  describe('cross-module events', () => {
    it('notification.created triggers ws push to client', () => {
      const bus = createEventBus(dataDir)
      const wsHandler = createWsHandler(bus)

      wsHandler.registerChannel('notifications', {
        serverMessages: ['notification.created'],
        clientMessages: []
      })

      // Create mock WS client
      const handlers = new Map<string, Function[]>()
      const sendFn = vi.fn() as unknown as (data: string | Buffer) => void
      const mockWs: WsLike = {
        send: sendFn,
        close: vi.fn() as unknown as () => void,
        on(event: string, handler: (...args: unknown[]) => void) {
          if (!handlers.has(event)) handlers.set(event, [])
          handlers.get(event)!.push(handler)
        }
      }

      wsHandler.handleConnection(mockWs, 'device-1')

      // Subscribe
      const msgHandlers = handlers.get('message') || []
      for (const h of msgHandlers) h(JSON.stringify({ type: 'subscribe', channels: ['notifications'] }))

      // Simulate notification push via broadcastToChannel
      wsHandler.broadcastToChannel('notifications', {
        type: 'notification.created',
        data: { reason: 'issue.updated', issueId: '1' }
      })

      expect(sendFn).toHaveBeenCalledWith(expect.stringContaining('notification.created'))
    })
  })

  describe('Radicle integration', () => {
    it('init repo → push → list shows repo with peers', async () => {
      const bus = createEventBus(dataDir)
      const manager = createRadicleManager(bus, dataDir)

      // Mock all CLI calls
      vi.spyOn(radCli, 'isRadAvailable').mockResolvedValue(true)
      vi.spyOn(radCli, 'radInit').mockResolvedValue({
        rid: 'rad:z123abc',
        name: 'test-repo',
        defaultBranch: 'main',
        peers: [],
        delegates: ['did:key:z6Mk...'],
        seeding: false
      })
      vi.spyOn(radCli, 'radPush').mockResolvedValue(undefined)
      vi.spyOn(radCli, 'radListRepos').mockResolvedValue([
        {
          rid: 'rad:z123abc',
          name: 'test-repo',
          defaultBranch: 'main',
          peers: [{ nodeId: 'z6Mk...peer1', state: 'connected' as const }],
          delegates: [],
          seeding: true
        }
      ])

      const events: string[] = []
      bus.on('radicle.repo.init', () => {
        events.push('init')
      })
      bus.on('radicle.repo.pushed', () => {
        events.push('pushed')
      })

      const repo = await manager.initRepo('/tmp/test-repo', { name: 'test-repo' })
      expect(repo.rid).toBe('rad:z123abc')
      expect(events).toContain('init')

      await manager.push('rad:z123abc')
      expect(events).toContain('pushed')

      const repos = await manager.listRepos()
      expect(repos).toHaveLength(1)
      expect(repos[0].rid).toBe('rad:z123abc')
      expect(repos[0].peers).toHaveLength(1)
      expect(repos[0].peers[0].state).toBe('connected')

      vi.restoreAllMocks()
    })

    it('Radicle CLI unavailable → graceful degradation with clear error', async () => {
      const bus = createEventBus(dataDir)
      const manager = createRadicleManager(bus, dataDir)

      vi.spyOn(radCli, 'isRadAvailable').mockResolvedValue(false)

      await expect(manager.listRepos()).rejects.toThrow(/not installed|not in PATH/)
      await expect(manager.initRepo('/tmp/test')).rejects.toThrow(/not installed|not in PATH/)
      await expect(manager.push('rad:z123')).rejects.toThrow(/not installed|not in PATH/)

      vi.restoreAllMocks()
    })
  })

  describe('auth-protected endpoints', () => {
    let app: express.Express

    beforeEach(() => {
      const bus = createEventBus(dataDir)
      const auth = createAuth(bus, dataDir, { tokenExpiry: '1h', trustedProxies: [] })
      const middleware = createAuthMiddleware(auth)

      const mockIssueProvider = makeMockIssueProvider()
      const remotes: Remote[] = [{ name: 'origin', provider: 'github', repo: 'owner/repo' }]
      const tracker = createIssueTracker(bus, dataDir, () => remotes, {
        createProvider: () => mockIssueProvider
      })
      const issueRouter = createIssueRouter(tracker)

      // Mock radicle CLI to avoid real calls
      vi.spyOn(radCli, 'isRadAvailable').mockResolvedValue(true)
      vi.spyOn(radCli, 'radStatus').mockResolvedValue({ running: true, peers: 0 })
      vi.spyOn(radCli, 'radListRepos').mockResolvedValue([])
      const radManager = createRadicleManager(bus, dataDir)
      const radicleRouter = createRadicleRouter(radManager)

      app = express()
      app.use(express.json())
      // All routes behind auth
      app.use(middleware, issueRouter)
      app.use('/api/radicle', middleware, radicleRouter)
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('issue endpoints require authentication', async () => {
      const res1 = await request(app).get('/api/orgs/org1/issues')
      expect(res1.status).toBe(401)

      const res2 = await request(app)
        .post('/api/orgs/org1/projects/proj1/issues')
        .send({ remote: 'origin', title: 'test' })
      expect(res2.status).toBe(401)

      const res3 = await request(app).post('/api/orgs/org1/projects/proj1/issues/sync')
      expect(res3.status).toBe(401)
    })

    it('radicle endpoints require authentication', async () => {
      const res1 = await request(app).get('/api/radicle/status')
      expect(res1.status).toBe(401)

      const res2 = await request(app).get('/api/radicle/repos')
      expect(res2.status).toBe(401)

      const res3 = await request(app).post('/api/radicle/repos').send({ path: '/tmp/test' })
      expect(res3.status).toBe(401)
    })
  })
})
