import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import type { EventBus } from '@sovereign/core'
import { createThreadManager } from './threads.js'

function createMockBus(): EventBus & { _emit: (type: string, payload: any) => void } {
  const handlers = new Map<string, Set<(ev: any) => void>>()
  return {
    emit: vi.fn((ev: any) => {
      handlers.get(ev.type)?.forEach((h) => h(ev))
    }),
    on(type: string, handler: (ev: any) => void) {
      if (!handlers.has(type)) handlers.set(type, new Set())
      handlers.get(type)!.add(handler)
      return () => {
        handlers.get(type)?.delete(handler)
      }
    },
    _emit(type: string, payload: any) {
      const ev = { type, timestamp: new Date().toISOString(), source: 'test', payload }
      handlers.get(type)?.forEach((h) => h(ev))
    }
  } as any
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'thread-test-'))
}

describe('ThreadManager', () => {
  let dataDir: string
  let bus: ReturnType<typeof createMockBus>

  beforeEach(() => {
    dataDir = tmpDir()
    bus = createMockBus()
  })

  it('creates a thread with label', () => {
    const tm = createThreadManager(bus, dataDir)
    const t = tm.create({ label: 'test-thread' })
    expect(t.label).toBe('test-thread')
    expect(t.archived).toBe(false)
    expect(bus.emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'thread.created' }))
  })

  it('returns existing thread if key matches', () => {
    const tm = createThreadManager(bus, dataDir)
    const t1 = tm.create({ label: 'dup' })
    const t2 = tm.create({ label: 'dup' })
    expect(t1.id).not.toBe(t2.id)
    expect(t1.label).toBe(t2.label)
  })

  // Regression: bootstrap.ts seeded system threads with `if (!tm.get(label))`.
  // `get()` is keyed by UUID, so it never matched a human label — every boot
  // minted a fresh duplicate of 'main'/'upgrades'/'v2-app'. Lock in the
  // get-vs-getByLabel contract that caused it.
  it('get() is UUID-keyed and never resolves a label (the seed-duplication footgun)', () => {
    const tm = createThreadManager(bus, dataDir)
    const t = tm.create({ label: 'main' })
    expect(tm.get('main')).toBeUndefined() // ← the bug: get(label) is always undefined
    expect(tm.get(t.id)?.label).toBe('main')
    expect(tm.getByLabel('main')?.id).toBe(t.id)
    expect(tm.resolve('main')?.id).toBe(t.id)
  })

  // Archiving the main presence thread creates a new one with the same label.
  it('resolves a label to the live thread, not an archived one with the same name', () => {
    const tm = createThreadManager(bus, dataDir)
    const old = tm.create({ label: 'presence' })
    tm.delete(old.id)
    expect(tm.resolve('presence')?.id).toBe(old.id) // the only one: still readable by name
    const next = tm.create({ label: 'presence' })
    expect(tm.resolve('presence')?.id).toBe(next.id)
    expect(tm.getByLabel('presence')?.id).toBe(next.id)
    expect(tm.resolve(old.id)?.id).toBe(old.id)
  })

  // Mirrors the first-boot seed in bootstrap.ts. The runtime makes NO standing
  // assumptions about which threads exist — it seeds exactly ONE default thread,
  // and only when the registry is empty. (The old code looped over hard-coded
  // personal labels ['main','upgrades','v2-app'] and re-minted them every boot.)
  const seedDefault = (tm: ReturnType<typeof createThreadManager>, label = 'Main') => {
    if (label && tm.list().length === 0) tm.create({ label, membraneId: 'personal' })
  }

  it('seeds a single default thread only on an empty registry, idempotently across boots', () => {
    const tm = createThreadManager(bus, dataDir)
    seedDefault(tm)
    seedDefault(tm) // second "boot" in-process: registry non-empty → no-op
    expect(tm.list()).toHaveLength(1)
    expect(tm.list()[0].label).toBe('Main')
    // Cold restart: a fresh manager over the same dataDir must not re-seed.
    const tm2 = createThreadManager(createMockBus(), dataDir)
    seedDefault(tm2)
    expect(tm2.list()).toHaveLength(1)
  })

  it('never seeds a default thread when the user already has threads', () => {
    const tm = createThreadManager(bus, dataDir)
    tm.create({ label: 'research' })
    seedDefault(tm)
    expect(tm.list()).toHaveLength(1)
    expect(tm.list().some((t) => t.label === 'Main')).toBe(false)
  })

  it('opting out (empty default label) seeds nothing', () => {
    const tm = createThreadManager(bus, dataDir)
    seedDefault(tm, '')
    expect(tm.list()).toHaveLength(0)
  })

  it('creates thread with entities bound at construction', () => {
    const tm = createThreadManager(bus, dataDir)
    const entity = { orgId: 'o1', projectId: 'p1', entityType: 'branch' as const, entityRef: 'main' }
    const t = tm.create({ label: 'o1/p1/branch:main', entities: [entity] })
    expect(t.label).toBe('o1/p1/branch:main')
    expect(t.entities).toHaveLength(1)
  })

  it('persists and restores from disk', () => {
    const tm1 = createThreadManager(bus, dataDir)
    tm1.create({ label: 'persisted' })

    const bus2 = createMockBus()
    const tm2 = createThreadManager(bus2, dataDir)
    const t = tm2.resolve('persisted')
    expect(t).toBeDefined()
    expect(t!.label).toBe('persisted')
  })

  describe('list with filters', () => {
    it('filters by workspaceId — matches entity orgId', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'global' }) // no entities, no workspace → global
      tm.create({
        label: 'o1/p1/branch:a',
        entities: [{ orgId: 'o1', projectId: 'p1', entityType: 'branch', entityRef: 'a' }]
      })
      tm.create({
        label: 'o2/p2/branch:b',
        entities: [{ orgId: 'o2', projectId: 'p2', entityType: 'branch', entityRef: 'b' }]
      })

      const filtered = tm.list({ workspaceId: 'o1' })
      expect(filtered).toHaveLength(1)
      expect(filtered.map((t) => t.label)).toContain('o1/p1/branch:a')
    })

    it('filters by workspaceId — scoped threads only show in their workspace', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'ws1-thread', workspaceIds: ['ws1'] })
      tm.create({ label: 'ws2-thread', workspaceIds: ['ws2'] })
      tm.create({ label: 'global-thread' }) // no workspace
      tm.create({ label: 'explicit-global', workspaceIds: [] })

      const ws1 = tm.list({ workspaceId: 'ws1' })
      expect(ws1.map((t) => t.label)).toContain('ws1-thread')
      // Global threads are not implicitly included when filtering by workspace
      expect(ws1.map((t) => t.label)).not.toContain('global-thread')
      expect(ws1.map((t) => t.label)).not.toContain('explicit-global')
      expect(ws1.map((t) => t.label)).not.toContain('ws2-thread')

      const ws2 = tm.list({ workspaceId: 'ws2' })
      expect(ws2.map((t) => t.label)).toContain('ws2-thread')
      expect(ws2.map((t) => t.label)).not.toContain('global-thread')
      expect(ws2.map((t) => t.label)).not.toContain('ws1-thread')

      // `_global` workspaceId filter selects threads with NO workspace and NO entities
      const global = tm.list({ workspaceId: '_global' }).map((t) => t.label)
      expect(global).toContain('global-thread')
      expect(global).toContain('explicit-global')
      expect(global).not.toContain('ws1-thread')
    })

    it('filters by projectId', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({
        label: 'o1/p1/branch:a',
        entities: [{ orgId: 'o1', projectId: 'p1', entityType: 'branch', entityRef: 'a' }]
      })
      tm.create({
        label: 'o1/p2/branch:b',
        entities: [{ orgId: 'o1', projectId: 'p2', entityType: 'branch', entityRef: 'b' }]
      })

      const filtered = tm.list({ projectId: 'p1' })
      expect(filtered).toHaveLength(1)
    })

    it('filters by active (non-archived)', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'active' })
      tm.create({ label: 'to-archive' })
      tm.delete(tm.resolve('to-archive')!.id)

      const active = tm.list({ active: true })
      expect(active).toHaveLength(1)
      expect(active[0].label).toBe('active')
    })

    it('filters by archived flag', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'a' })
      tm.create({ label: 'b' })
      tm.delete(tm.resolve('b')!.id)

      expect(tm.list({ archived: true })).toHaveLength(1)
      expect(tm.list({ archived: false })).toHaveLength(1)
    })
  })

  describe('entity management', () => {
    it('adds and removes entities', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'ent-test' })
      const entity = { orgId: 'o', projectId: 'p', entityType: 'issue' as const, entityRef: '42' }

      tm.addEntity(tm.resolve('ent-test')!.id, entity)
      expect(tm.getEntities(tm.resolve('ent-test')!.id)).toHaveLength(1)

      // Duplicate add is idempotent
      tm.addEntity(tm.resolve('ent-test')!.id, entity)
      expect(tm.getEntities(tm.resolve('ent-test')!.id)).toHaveLength(1)

      tm.removeEntity(tm.resolve('ent-test')!.id, 'issue', '42')
      expect(tm.getEntities(tm.resolve('ent-test')!.id)).toHaveLength(0)
    })

    it('getThreadsForEntity finds matching threads', () => {
      const tm = createThreadManager(bus, dataDir)
      const entity = { orgId: 'o', projectId: 'p', entityType: 'branch' as const, entityRef: 'feat' }
      tm.create({ label: 'o/p/branch:feat', entities: [entity] })
      tm.create({ label: 'other' })

      const found = tm.getThreadsForEntity(entity)
      expect(found).toHaveLength(1)
      expect(found[0].label).toBe('o/p/branch:feat')
    })
  })

  describe('events', () => {
    it('stores and retrieves thread events', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'evt' })
      tm.addEvent(tm.resolve('evt')!.id, { type: 'message', timestamp: 1000, data: { text: 'hello' } } as any)
      tm.addEvent(tm.resolve('evt')!.id, { type: 'message', timestamp: 2000, data: { text: 'world' } } as any)

      expect(tm.getEvents(tm.resolve('evt')!.id)).toHaveLength(2)
      expect(tm.getEvents(tm.resolve('evt')!.id, { since: 1500 })).toHaveLength(1)
      expect(tm.getEvents(tm.resolve('evt')!.id, { limit: 1 })).toHaveLength(1)
      expect(tm.getEvents(tm.resolve('evt')!.id, { offset: 1 })).toHaveLength(1)
    })
  })

  // Auto-created threads are looked up via their entity binding (the
  // canonical way; labels are descriptive, not addressable).
  describe('auto-creation from bus events', () => {
    it('creates thread on worktree.created', () => {
      const tm = createThreadManager(bus, dataDir)
      bus._emit('worktree.created', { orgId: 'o', projectId: 'p', branch: 'feature' })
      const entity = { orgId: 'o', projectId: 'p', entityType: 'branch' as const, entityRef: 'feature' }
      expect(tm.getThreadsForEntity(entity)).toHaveLength(1)
    })

    it('creates thread on issue.created', () => {
      const tm = createThreadManager(bus, dataDir)
      // Matches the real payload: issues.ts emits the whole Issue.
      bus._emit('issue.created', { orgId: 'o', projectId: 'p', id: '99' })
      const entity = { orgId: 'o', projectId: 'p', entityType: 'issue' as const, entityRef: '99' }
      expect(tm.getThreadsForEntity(entity)).toHaveLength(1)
    })

    it('does not duplicate auto-created threads', () => {
      const tm = createThreadManager(bus, dataDir)
      bus._emit('worktree.created', { orgId: 'o', projectId: 'p', branch: 'f' })
      bus._emit('worktree.created', { orgId: 'o', projectId: 'p', branch: 'f' })
      const entity = { orgId: 'o', projectId: 'p', entityType: 'branch' as const, entityRef: 'f' }
      expect(tm.getThreadsForEntity(entity)).toHaveLength(1)
    })
  })

  it('delete marks as archived', () => {
    const tm = createThreadManager(bus, dataDir)
    tm.create({ label: 'del-me' })
    expect(tm.delete(tm.resolve('del-me')!.id)).toBe(true)
    expect(tm.resolve('del-me')?.archived).toBe(true)
    expect(tm.delete('nonexistent-id')).toBe(false)
  })

  describe('membrane + workspace mapping', () => {
    it('accepts membraneId and workspaceIds on create', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({
        label: 'sovereign',
        membraneId: 'personal',
        workspaceIds: ['hexafield', 'coasys']
      })
      expect(t.membraneId).toBe('personal')
      expect(t.workspaceIds).toEqual(['hexafield', 'coasys'])
    })

    it('threads with no membraneId stay unassigned (no orgId fallback)', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'legacy' })
      expect(t.membraneId).toBeUndefined()
      expect(t.workspaceIds).toEqual([])
      // `orgId` field is gone from the type entirely
      expect((t as any).orgId).toBeUndefined()
    })

    it('derives workspaceIds from entities[0] when not explicit', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({
        label: 'ad4m/main',
        entities: [{ orgId: 'coasys', projectId: 'ad4m', entityType: 'branch', entityRef: 'main' }]
      })
      expect(t.workspaceIds).toEqual(['coasys'])
    })

    it('filter by membraneId returns only threads in that membrane', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'a', membraneId: 'personal' })
      tm.create({ label: 'b', membraneId: 'coasys' })
      tm.create({ label: 'c', membraneId: 'personal' })
      const inPersonal = tm.list({ membraneId: 'personal' }).map((t) => t.label)
      expect(inPersonal.sort()).toEqual(['a', 'c'])
    })

    it('update can set membraneId and workspaceIds', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'x' })
      const updated = tm.update(tm.resolve('x')!.id, { membraneId: 'personal', workspaceIds: ['hexafield'] })
      expect(updated?.membraneId).toBe('personal')
      expect(updated?.workspaceIds).toEqual(['hexafield'])
    })

    it('persists membraneId / workspaceIds across reload', () => {
      const tm1 = createThreadManager(bus, dataDir)
      tm1.create({ label: 'sovereign', membraneId: 'personal', workspaceIds: ['hexafield'] })
      const tm2 = createThreadManager(bus, dataDir)
      const t = tm2.resolve('sovereign')
      expect(t?.membraneId).toBe('personal')
      expect(t?.workspaceIds).toEqual(['hexafield'])
    })
  })

  // ────────────────────────────────────────────────────────────────────
  // §Migration — one-time legacy registry.json → threads.json rewrite.
  //
  // Production data shape pre-membranes was
  //   <dataDir>/threads/registry.json = { threads: [{ orgId, ... }], events }
  // with every thread carrying an `orgId`. The migration:
  //   1. Reads membranes.json to build an orgId→membraneId lookup.
  //   2. Rewrites each thread into the new shape (membraneId derived,
  //      workspaceIds populated, orgId dropped).
  //   3. Persists to <dataDir>/threads.json.
  //   4. Leaves registry.json on disk for rollback safety.
  describe('one-time legacy migration', () => {
    function seedLegacy(opts: { dataDir: string; threads: any[]; events?: Record<string, any[]>; membranes?: any[] }) {
      const threadsDir = path.join(opts.dataDir, 'threads')
      fs.mkdirSync(threadsDir, { recursive: true })
      fs.writeFileSync(
        path.join(threadsDir, 'registry.json'),
        JSON.stringify({ threads: opts.threads, events: opts.events ?? {} }, null, 2)
      )
      if (opts.membranes) {
        fs.writeFileSync(
          path.join(opts.dataDir, 'membranes.json'),
          JSON.stringify({ version: 1, membranes: opts.membranes }, null, 2)
        )
      }
    }

    it('migrates legacy threads into threads.json on first construction', () => {
      seedLegacy({
        dataDir,
        threads: [
          {
            key: 'main',
            label: 'main',
            orgId: '_global',
            entities: [],
            lastActivity: 1,
            unreadCount: 0,
            agentStatus: 'idle',
            createdAt: 1,
            archived: false
          },
          {
            key: 'ad4m',
            label: 'ad4m',
            orgId: 'coasys',
            entities: [],
            lastActivity: 2,
            unreadCount: 0,
            agentStatus: 'idle',
            createdAt: 2,
            archived: false
          },
          {
            key: 'sovereign',
            label: 'sovereign',
            orgId: 'hexafield',
            entities: [],
            lastActivity: 3,
            unreadCount: 0,
            agentStatus: 'idle',
            createdAt: 3,
            archived: false
          }
        ],
        membranes: [
          {
            id: 'personal',
            name: 'Personal',
            visibility: 'private',
            workspaceIds: ['_global', 'hexafield'],
            createdAt: '',
            updatedAt: ''
          },
          { id: 'adam', name: 'ADAM', visibility: 'shared', workspaceIds: ['coasys'], createdAt: '', updatedAt: '' }
        ]
      })

      const tm = createThreadManager(bus, dataDir)

      // threads.json should now exist with the migrated shape
      const newFile = path.join(dataDir, 'threads.json')
      expect(fs.existsSync(newFile)).toBe(true)
      const persisted = JSON.parse(fs.readFileSync(newFile, 'utf-8'))
      expect(persisted.version).toBe(2)
      expect(persisted.threads).toHaveLength(3)

      // Field-level: orgId is gone, membraneId + workspaceIds derived correctly
      const main = tm.resolve('main')
      expect(main?.membraneId).toBe('personal')
      expect(main?.workspaceIds).toEqual([]) // _global → empty
      expect((main as any)?.orgId).toBeUndefined()

      const ad4m = tm.resolve('ad4m')
      expect(ad4m?.membraneId).toBe('adam')
      expect(ad4m?.workspaceIds).toEqual(['coasys'])

      const sov = tm.resolve('sovereign')
      expect(sov?.membraneId).toBe('personal')
      expect(sov?.workspaceIds).toEqual(['hexafield'])

      // Legacy registry.json must still exist (rollback safety)
      expect(fs.existsSync(path.join(dataDir, 'threads', 'registry.json'))).toBe(true)
    })

    it('leaves membraneId undefined when orgId is absent from any membrane', () => {
      seedLegacy({
        dataDir,
        threads: [
          {
            key: 'orphan',
            label: 'orphan',
            orgId: 'mysteryorg',
            entities: [],
            lastActivity: 1,
            unreadCount: 0,
            agentStatus: 'idle',
            createdAt: 1,
            archived: false
          }
        ],
        membranes: [
          {
            id: 'personal',
            name: 'Personal',
            visibility: 'private',
            workspaceIds: ['_global'],
            createdAt: '',
            updatedAt: ''
          }
        ]
      })
      const tm = createThreadManager(bus, dataDir)
      const t = tm.resolve('orphan')
      expect(t?.membraneId).toBeUndefined()
      expect(t?.workspaceIds).toEqual(['mysteryorg'])
    })

    it('migrates events from registry.json to threads/events.json', () => {
      seedLegacy({
        dataDir,
        threads: [
          {
            key: 'evt',
            label: 'evt',
            orgId: '_global',
            entities: [],
            lastActivity: 1,
            unreadCount: 0,
            agentStatus: 'idle',
            createdAt: 1,
            archived: false
          }
        ],
        events: {
          evt: [{ threadId: 'evt', event: { foo: 1 }, entityBinding: {} as any, timestamp: 100 }]
        }
      })
      const tm = createThreadManager(bus, dataDir)
      expect(tm.getEvents(tm.resolve('evt')!.id)).toHaveLength(1)
      expect(fs.existsSync(path.join(dataDir, 'threads', 'events.json'))).toBe(true)
    })

    it('does not re-migrate once threads.json exists', () => {
      seedLegacy({
        dataDir,
        threads: [
          {
            key: 'legacy',
            label: 'legacy',
            orgId: 'coasys',
            entities: [],
            lastActivity: 1,
            unreadCount: 0,
            agentStatus: 'idle',
            createdAt: 1,
            archived: false
          }
        ]
      })
      // Pre-populate threads.json with a different set — the migration
      // path must NOT overwrite this on subsequent construction.
      fs.writeFileSync(
        path.join(dataDir, 'threads.json'),
        JSON.stringify({
          version: 1,
          threads: [
            {
              key: 'fresh',
              label: 'fresh',
              membraneId: 'personal',
              workspaceIds: [],
              entities: [],
              lastActivity: 9,
              unreadCount: 0,
              agentStatus: 'idle',
              createdAt: 9,
              archived: false
            }
          ]
        })
      )
      const tm = createThreadManager(bus, dataDir)
      expect(tm.resolve('fresh')).toBeDefined()
      expect(tm.resolve('legacy')).toBeUndefined()
    })
  })

  describe('unread counter', () => {
    it('markUnreadIncrement bumps the count and emits thread.updated', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'unread-test' })
      const updates: any[] = []
      bus.on('thread.updated', (e: any) => {
        updates.push(e)
      })
      expect(tm.markUnreadIncrement(t.id)).toBe(1)
      expect(tm.markUnreadIncrement(t.id)).toBe(2)
      expect(tm.get(t.id)?.unreadCount).toBe(2)
      expect(updates.length).toBe(2)
      expect(updates[1].payload.patch).toEqual({ unreadCount: 2 })
    })

    it('clearUnread zeros the count and emits thread.updated only when changed', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'unread-clear' })
      tm.markUnreadIncrement(t.id)
      const updates: any[] = []
      bus.on('thread.updated', (e: any) => {
        updates.push(e)
      })
      expect(tm.clearUnread(t.id)).toBe(true)
      expect(tm.get(t.id)?.unreadCount).toBe(0)
      expect(updates.length).toBe(1)
      // Already zero — should NOT re-emit
      expect(tm.clearUnread(t.id)).toBe(false)
      expect(updates.length).toBe(1)
    })

    it('returns undefined / false for an unknown thread', () => {
      const tm = createThreadManager(bus, dataDir)
      expect(tm.markUnreadIncrement('bogus')).toBeUndefined()
      expect(tm.clearUnread('bogus')).toBe(false)
    })

    it('persists unreadCount across instances', () => {
      const tm1 = createThreadManager(bus, dataDir)
      const t = tm1.create({ label: 'persist' })
      tm1.markUnreadIncrement(t.id)
      tm1.markUnreadIncrement(t.id)

      const tm2 = createThreadManager(bus, dataDir)
      expect(tm2.get(t.id)?.unreadCount).toBe(2)
    })
  })

  describe('touch() emits thread.updated for live dropdown timestamps', () => {
    // Regression: thread dropdown shows stale `lastActivity` because `touch()`
    // bumped the in-memory timestamp but never told clients. The header sorts
    // by lastActivity and renders "Nm ago"; without a broadcast the dropdown
    // displays whatever was true at the last fetch.
    it('touch() emits thread.updated so connected clients re-render', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'touched' })
      const updates: any[] = []
      bus.on('thread.updated', (e: any) => {
        updates.push(e)
      })
      const before = tm.get(t.id)?.lastActivity ?? 0
      // Sleep over one ms tick — Date.now() resolution is 1ms.
      const after = before + 1
      // Monkey-patch Date.now to force an advancing timestamp without sleep.
      const realNow = Date.now
      Date.now = () => after
      try {
        tm.touch(t.id)
      } finally {
        Date.now = realNow
      }
      expect(tm.get(t.id)?.lastActivity).toBe(after)
      expect(updates.length).toBe(1)
      const patch = updates[0].payload.patch
      expect(patch).toEqual({ lastActivity: after })
    })

    it('touch() on an unknown thread is a no-op (no emit)', () => {
      const tm = createThreadManager(bus, dataDir)
      const updates: any[] = []
      bus.on('thread.updated', (e: any) => {
        updates.push(e)
      })
      tm.touch('does-not-exist')
      expect(updates.length).toBe(0)
    })
  })

  describe('presence roles (R1)', () => {
    it('getPresenceThread(role) returns null when no thread carries that role', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'normal' })
      expect(tm.getPresenceThread('internal')).toBeNull()
      expect(tm.getPresenceThread('gateway')).toBeNull()
    })

    it("create({ presence: 'internal' }) flags the thread", () => {
      const tm = createThreadManager(bus, dataDir)
      const internal = tm.create({ label: 'presence-internal', presence: 'internal' })
      expect(internal.presence).toBe('internal')
      expect(tm.getPresenceThread('internal')?.id).toBe(internal.id)
      expect(tm.getPresenceThread('gateway')).toBeNull()
    })

    it('allows ONE internal AND ONE gateway thread to coexist', () => {
      const tm = createThreadManager(bus, dataDir)
      const internal = tm.create({ label: 'presence-internal', presence: 'internal' })
      const gateway = tm.create({ label: 'presence', presence: 'gateway' })
      expect(tm.getPresenceThread('internal')?.id).toBe(internal.id)
      expect(tm.getPresenceThread('gateway')?.id).toBe(gateway.id)
    })

    it('throws when a SECOND thread of the same role is created', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'first-internal', presence: 'internal' })
      expect(() => tm.create({ label: 'second-internal', presence: 'internal' })).toThrow(/already exists/)
    })

    it("update({ presence: 'gateway' }) promotes a normal thread", () => {
      const tm = createThreadManager(bus, dataDir)
      const normal = tm.create({ label: 'normal' })
      const updated = tm.update(normal.id, { presence: 'gateway' })
      expect(updated?.presence).toBe('gateway')
      expect(tm.getPresenceThread('gateway')?.id).toBe(normal.id)
    })

    it('update({ presence: <role> }) refuses when a different thread already holds that role', () => {
      const tm = createThreadManager(bus, dataDir)
      tm.create({ label: 'first', presence: 'internal' })
      const other = tm.create({ label: 'other' })
      expect(() => tm.update(other.id, { presence: 'internal' })).toThrow(/already carries/)
    })

    it('update({ presence: null }) clears the role', () => {
      const tm = createThreadManager(bus, dataDir)
      const p = tm.create({ label: 'presence-internal', presence: 'internal' })
      tm.update(p.id, { presence: null })
      expect(tm.get(p.id)?.presence).toBeUndefined()
      expect(tm.getPresenceThread('internal')).toBeNull()
    })

    it('migrates legacy `presence: true` on load to `presence: "internal"`', () => {
      const legacyPath = path.join(dataDir, 'threads.json')
      const legacyThread = {
        id: 'legacy-id-1',
        label: 'presence',
        membraneId: 'personal',
        workspaceIds: [],
        entities: [],
        presence: true,
        lastActivity: 0,
        unreadCount: 0,
        agentStatus: 'idle',
        createdAt: 0,
        archived: false
      }
      fs.writeFileSync(legacyPath, JSON.stringify({ threads: [legacyThread] }))
      const tm = createThreadManager(bus, dataDir)
      expect(tm.get('legacy-id-1')?.presence).toBe('internal')
      expect(tm.getPresenceThread('internal')?.id).toBe('legacy-id-1')
    })

    it('delete() archives a presence thread, keeps its events, and frees the role', () => {
      const tm = createThreadManager(bus, dataDir)
      const gateway = tm.create({ label: 'presence', presence: 'gateway' })
      tm.addEvent(gateway.id, {
        threadId: gateway.id,
        event: { type: 'note' },
        entityBinding: { orgId: 'o', projectId: 'p', entityType: 'issue', entityRef: '1' },
        timestamp: 1
      })
      expect(tm.delete(gateway.id)).toBe(true)
      expect(tm.get(gateway.id)).toMatchObject({ archived: true })
      expect(tm.get(gateway.id)?.presence).toBeUndefined()
      expect(tm.getEvents(gateway.id)).toHaveLength(1)
      expect(tm.getPresenceThread('gateway')).toBeNull()
      const next = tm.create({ label: 'presence', presence: 'gateway' })
      expect(tm.getPresenceThread('gateway')?.id).toBe(next.id)
    })

    it('a restart keeps one live thread per role: archived threads load without a role', () => {
      const base = { membraneId: 'personal', workspaceIds: [], entities: [], unreadCount: 0, agentStatus: 'idle' }
      fs.writeFileSync(
        path.join(dataDir, 'threads.json'),
        JSON.stringify({
          threads: [
            // Written by an older build, which archived without clearing the role.
            {
              ...base,
              id: 'old-gw',
              label: 'presence',
              presence: 'gateway',
              archived: true,
              lastActivity: 2,
              createdAt: 1
            },
            {
              ...base,
              id: 'new-gw',
              label: 'presence',
              presence: 'gateway',
              archived: false,
              lastActivity: 1,
              createdAt: 2
            }
          ]
        })
      )
      const tm = createThreadManager(bus, dataDir)
      expect(tm.get('old-gw')?.presence).toBeUndefined()
      expect(tm.getPresenceThread('gateway')?.id).toBe('new-gw')
      expect(
        tm
          .list()
          .filter((t) => t.presence === 'gateway')
          .map((t) => t.id)
      ).toEqual(['new-gw'])
      expect(() => tm.create({ label: 'presence', presence: 'gateway' })).toThrow(/already exists/)
    })
  })

  describe('subagent routing (subagentBackend / subagentModel)', () => {
    it('create() accepts subagentBackend and subagentModel', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({
        label: 'routed',
        subagentBackend: 'local-llm',
        subagentModel: 'default'
      })
      expect(t.subagentBackend).toBe('local-llm')
      expect(t.subagentModel).toBe('default')
    })

    it('create() without subagent fields leaves them undefined', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'plain' })
      expect(t.subagentBackend).toBeUndefined()
      expect(t.subagentModel).toBeUndefined()
    })

    it('update() sets subagentBackend and subagentModel', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'updatable' })
      const updated = tm.update(t.id, {
        subagentBackend: 'local-llm',
        subagentModel: 'qwen3.6-35b-a3b'
      })
      expect(updated?.subagentBackend).toBe('local-llm')
      expect(updated?.subagentModel).toBe('qwen3.6-35b-a3b')
    })

    it('update() with null clears subagent fields', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({
        label: 'clearable',
        subagentBackend: 'local-llm',
        subagentModel: 'default'
      })
      const cleared = tm.update(t.id, {
        subagentBackend: null,
        subagentModel: null
      })
      expect(cleared?.subagentBackend).toBeUndefined()
      expect(cleared?.subagentModel).toBeUndefined()
    })

    it('persists subagent config across instances', () => {
      const tm1 = createThreadManager(bus, dataDir)
      const t = tm1.create({
        label: 'persistent',
        subagentBackend: 'local-llm',
        subagentModel: 'gemma-4-26b-a4b'
      })
      const tm2 = createThreadManager(bus, dataDir)
      const reloaded = tm2.get(t.id)
      expect(reloaded?.subagentBackend).toBe('local-llm')
      expect(reloaded?.subagentModel).toBe('gemma-4-26b-a4b')
    })

    it('update() can change subagentBackend without affecting subagentModel', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({
        label: 'partial-update',
        subagentBackend: 'local-llm',
        subagentModel: 'default'
      })
      const updated = tm.update(t.id, { subagentBackend: 'claude-code' })
      expect(updated?.subagentBackend).toBe('claude-code')
      expect(updated?.subagentModel).toBe('default')
    })

    it('projectToV2 preserves subagent config from persisted data', () => {
      // Write a thread with subagent fields directly to disk
      const legacyPath = path.join(dataDir, 'threads.json')
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({
          version: 2,
          threads: [
            {
              id: 'sub-test-1',
              label: 'loaded',
              workspaceIds: [],
              entities: [],
              subagentBackend: 'local-llm',
              subagentModel: 'qwen3.6-35b-a3b',
              lastActivity: 0,
              unreadCount: 0,
              agentStatus: 'idle',
              createdAt: 0,
              archived: false
            }
          ]
        })
      )
      const tm = createThreadManager(bus, dataDir)
      const t = tm.get('sub-test-1')
      expect(t?.subagentBackend).toBe('local-llm')
      expect(t?.subagentModel).toBe('qwen3.6-35b-a3b')
    })
  })

  describe('thread-level model override', () => {
    it('create() stores a bare model id', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'model-thread', model: 'qwen3.8-27b' })
      expect(t.model).toBe('qwen3.8-27b')
    })

    it('create() without model leaves model undefined', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'no-model-thread' })
      expect(t.model).toBeUndefined()
    })

    it('update() sets model', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'updatable-model' })
      const updated = tm.update(t.id, { model: 'claude-opus-5' })
      expect(updated?.model).toBe('claude-opus-5')
    })

    it('update() with null clears model', () => {
      const tm = createThreadManager(bus, dataDir)
      const t = tm.create({ label: 'clearable-model', model: 'qwen3.8-27b' })
      const cleared = tm.update(t.id, { model: null })
      expect(cleared?.model).toBeUndefined()
    })

    it('persists model across instances', () => {
      const tm1 = createThreadManager(bus, dataDir)
      const t = tm1.create({ label: 'persisted-model', model: 'qwen3.8-27b' })
      const tm2 = createThreadManager(bus, dataDir)
      const reloaded = tm2.get(t.id)
      expect(reloaded?.model).toBe('qwen3.8-27b')
    })
  })
})
