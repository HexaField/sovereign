import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus, type BusEvent, type EventBus, type ForgeGraph } from '@sovereign/core'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createForgeRouter } from './routes.js'
import { resolveScope, type ScopeSource } from './scope.js'
import { createForgeService, type ForgeService, type ForgeServiceDeps } from './service.js'
import { change, createFakeForge, createTestTaskPort, issue, type FakeForge, type TestTaskPort } from './testing.js'
import type { ForgeConfig } from './types.js'

const WIDGET = 'acme-labs/widget'
const GADGET = 'acme-labs/gadget'
const NOW = Date.parse('2026-10-16T12:00:00Z')
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()
const nid = (repo: string, n: number) => `github:github.com/${repo}#${n}`

/** A checkout whose origin points at `remote`. */
function checkout(dir: string, remote: string) {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${remote}\n`)
}

describe('forge service', () => {
  let tmp: string
  let forge: FakeForge
  let port: TestTaskPort
  let bus: EventBus
  let service: ForgeService
  let now: number
  let sent: Array<{ threadId: string; text: string }>
  let created: Array<{ membrane: string; label: string }>
  let busEvents: BusEvent[]
  let config: Partial<ForgeConfig>
  let scope: ScopeSource

  function make(extra: Partial<ForgeServiceDeps> = {}) {
    return createForgeService({
      dataDir: path.join(tmp, 'data'),
      config: () => config,
      scope,
      forgeRegistry: { forgeFor: () => forge },
      tasks: port,
      bus,
      threads: {
        createThread: async (membrane, label) => {
          created.push({ membrane, label })
          return `thread-${created.length}`
        },
        sendToThread: async (threadId, text) => {
          sent.push({ threadId, text })
        },
        presence: (id) => ({ label: `Thread ${id}`, status: 'working' })
      },
      now: () => now,
      log: () => {},
      ...extra
    })
  }

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-svc-'))
    now = NOW
    sent = []
    created = []
    busEvents = []
    const widgetDir = path.join(tmp, 'acme', 'widget')
    checkout(widgetDir, 'git@github.com:acme-labs/widget.git')
    fs.mkdirSync(path.join(widgetDir, 'plans'), { recursive: true })
    fs.writeFileSync(
      path.join(widgetDir, 'plans', 'sprockets.md'),
      '# Sprocket rework\n\nStatus: in progress\n\nCovers acme-labs/widget#50, and acme-labs/gadget#9.\n'
    )
    const membranes = [
      { id: 'acme', workspaceIds: ['acme-org'] },
      { id: 'empty', workspaceIds: [] }
    ]
    scope = {
      getMembrane: (id) => membranes.find((m) => m.id === id),
      listMembranes: () => membranes,
      getOrg: (id) => (id === 'acme-org' ? { id, path: path.join(tmp, 'acme') } : undefined),
      listProjects: (orgId) => (orgId === 'acme-org' ? [{ id: 'widget', name: 'widget', repoPath: widgetDir }] : [])
    }
    config = { enabled: true, identities: { github: 'hex-agent' }, repos: { acme: [WIDGET, GADGET] } }
    forge = createFakeForge()
    forge.put(
      change(WIDGET, 50, {
        createdAt: daysAgo(5),
        updatedAt: daysAgo(1),
        title: 'Stream teeth',
        body: '> ### Paired with: acme-labs/gadget#9'
      })
    )
    forge.put(change(WIDGET, 51, { updatedAt: daysAgo(2), base: { branch: 'feat/50' }, assignees: ['kit-bot'] }))
    forge.put(
      change(WIDGET, 30, {
        state: 'merged',
        updatedAt: daysAgo(60),
        closedAt: daysAgo(60),
        title: 'Ancient sprocket fix'
      })
    )
    forge.put(issue(WIDGET, 7, { updatedAt: daysAgo(3) }))
    forge.put(change(GADGET, 9, { updatedAt: daysAgo(1) }))
    forge.branches.set(WIDGET, [
      { name: 'dev', sha: 'd1' },
      { name: 'feat/50', sha: 'sha-50-1' }
    ])
    port = createTestTaskPort(path.join(tmp, 'tasks'))
    bus = createEventBus(path.join(tmp, 'bus'))
    bus.on('forge.*', (e) => {
      busEvents.push(e)
    })
    service = make()
  })
  afterEach(() => {
    service.stop()
    port.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('scopes a membrane: only the configured repos (a listed repo keeps its local checkout), plan dirs of its projects', () => {
    const s = resolveScope(scope, 'acme', { planDirs: ['plans', 'docs/plans'], repos: config.repos })!
    expect(s.repos.map((r) => r.repo)).toEqual([WIDGET, GADGET])
    expect(s.repos.find((r) => r.repo === WIDGET)!.checkouts.map((c) => c.path)).toEqual([
      path.join(tmp, 'acme', 'widget')
    ])
    // A project's remote is never synced unless it is listed.
    const optIn = resolveScope(scope, 'acme', { planDirs: [], repos: { acme: [GADGET] } })!
    expect(optIn.repos.map((r) => r.repo)).toEqual([GADGET])
    expect(resolveScope(scope, 'acme', { planDirs: [] })!.repos).toEqual([])
    expect(s.planDirs.map((d) => [d.project, d.repo])).toEqual([['acme-org/widget', WIDGET]])
    expect(service.membranes()).toEqual(['acme'])
  })

  it('changeForBranch: the cached PR a local branch heads, open before merged, trusted authors only, no forge call', async () => {
    const widgetDir = path.join(tmp, 'acme', 'widget')
    forge.put(change(WIDGET, 60, { head: { branch: 'feat/x', sha: 'x1' }, state: 'merged', updatedAt: daysAgo(1) }))
    forge.put(change(WIDGET, 61, { head: { branch: 'feat/x', sha: 'x2' }, state: 'draft', updatedAt: daysAgo(2) }))
    forge.put(change(WIDGET, 62, { head: { branch: 'feat/y', sha: 'y1' }, author: 'stranger', updatedAt: daysAgo(1) }))
    // Before any sync the cache is empty: nothing, and the lookup itself reads no forge.
    expect(service.changeForBranch(widgetDir, 'feat/x')).toBeUndefined()
    await service.sync('acme')
    const calls = forge.calls.length
    expect(service.changeForBranch(widgetDir, 'feat/x')?.ref.id).toBe('61')
    expect(service.changeForBranch(widgetDir, 'feat/50')?.ref.id).toBe('50')
    expect(service.changeForBranch(widgetDir, 'nope')).toBeUndefined()
    expect(service.changeForBranch(path.join(tmp, 'no-repo'), 'feat/x')).toBeUndefined()
    expect(service.changeForBranch(widgetDir, 'feat/y')?.ref.id).toBe('62')
    config = { ...config, trustedAuthors: { acme: ['alex-dev'] } }
    expect(service.changeForBranch(widgetDir, 'feat/y')).toBeUndefined()
    expect(forge.calls.length).toBe(calls)
  })

  it('syncs both repos and serves the window graph with stacks, pairing and plans; forge.updated on the bus', async () => {
    await service.sync('acme')
    const g: ForgeGraph = await service.graph('acme')
    const ids = g.nodes.map((n) => n.id)
    expect(ids).toEqual(
      expect.arrayContaining([
        nid(WIDGET, 50),
        nid(WIDGET, 51),
        nid(WIDGET, 7),
        nid(GADGET, 9),
        'plan:acme-org/widget/sprockets.md'
      ])
    )
    expect(ids).not.toContain(nid(WIDGET, 30))
    const has = (from: string, to: string, kind: string) =>
      g.edges.some((e) => e.from === from && e.to === to && e.kind === kind)
    expect(has(nid(WIDGET, 51), nid(WIDGET, 50), 'base')).toBe(true)
    expect(g.edges.some((e) => e.kind === 'paired')).toBe(true)
    expect(has('plan:acme-org/widget/sprockets.md', nid(WIDGET, 50), 'plans')).toBe(true)
    expect(has('plan:acme-org/widget/sprockets.md', nid(GADGET, 9), 'plans')).toBe(true)
    expect(g.since).toBe(daysAgo(21))
    expect(busEvents.map((e) => e.type)).toContain('forge.updated')
    // Search reaches history beyond the window once backfilled.
    while (await service.backfillStep('acme')) {
      /* drain */
    }
    expect((await service.search('acme', 'ancient')).nodes.map((n) => n.id)).toEqual([nid(WIDGET, 30)])
    const older = await service.graph('acme', { since: daysAgo(90), until: daysAgo(21) })
    // The window's items, plus the plan node that frames its stream
    expect(older.nodes.filter((n) => n.kind !== 'plan').map((n) => n.id)).toEqual([nid(WIDGET, 30)])
  })

  it('serves the plan node behind every shown stream, whatever the view filters (it frames the tree)', async () => {
    await service.sync('acme')
    await service.putViews('acme', [
      { id: 'mine', membrane: 'acme', title: 'Mine', repos: [], filters: { repos: [WIDGET] } }
    ])
    const g = await service.graph('acme', { view: 'mine' })
    const plan = 'plan:acme-org/widget/sprockets.md'
    expect(g.workstreams.some((w) => w.plan === plan)).toBe(true)
    expect(g.nodes.map((n) => n.id)).toContain(plan)
    // Items still follow the view: the gadget change is filtered out
    expect(g.nodes.map((n) => n.id)).not.toContain(nid(GADGET, 9))
  })

  it('loads a view that still carries retired filter keys, and drops them on save', async () => {
    const old = { repos: [WIDGET], zones: ['present'], states: ['open'], dim: true } as never
    const saved = await service.putViews('acme', [
      { id: 'old', membrane: 'acme', title: 'Old', repos: [], filters: old }
    ])
    expect(saved[0].filters).toEqual({ repos: [WIDGET] })
    expect((await service.getViews('acme'))[0].filters).toEqual({ repos: [WIDGET] })
    await service.sync('acme')
    expect((await service.graph('acme', { view: 'old' })).nodes.length).toBeGreaterThan(0)
  })

  it('asks the injected structureOf for every open change of a checked-out repo once per head, and carries the answer', async () => {
    service.stop()
    const asked: string[] = []
    const widgetDir = path.join(tmp, 'acme', 'widget')
    service = make({
      structureOf: async (repoPath, base, head) => {
        asked.push(`${repoPath} ${base} ${head}`)
        if (head === 'sha-51-1') throw new Error('index broke')
        return {
          base: 'b'.repeat(40),
          head,
          modules: [],
          symbols: { added: [], removed: [], modified: [] },
          reach: 2,
          parts: 1,
          tests: [],
          violations: [],
          units: [],
          graph: { symbols: [], edges: [] }
        }
      }
    })
    await service.sync('acme')
    await service.sync('acme')
    await new Promise((r) => setTimeout(r, 0))
    // gadget has no local checkout; #30 is merged
    expect(asked.sort()).toEqual([`${widgetDir} origin/dev sha-50-1`, `${widgetDir} origin/feat/50 sha-51-1`])
    const g = await service.graph('acme')
    const byId = new Map(g.nodes.map((n) => [n.id, n]))
    expect(byId.get(nid(WIDGET, 50))!.structure).toMatchObject({ state: 'ready', reach: 2, head: 'sha-50-1' })
    expect(byId.get(nid(WIDGET, 51))!.structure).toMatchObject({ state: 'failed', error: 'index broke' })
    expect(byId.get(nid(GADGET, 9))!.structure).toBeUndefined()
    expect((await service.node('acme', nid(WIDGET, 50)))!.structure).toMatchObject({ state: 'ready' })
  })

  it('assign: ensures the task, sets the thread, adds only its own identity on the forge, sends the prompt', async () => {
    await service.sync('acme')
    const r = await service.assign({ nodeId: nid(WIDGET, 51), newThread: { label: 'Widget 51' } })
    expect(r.threadId).toBe('thread-1')
    expect(created).toEqual([{ membrane: 'acme', label: 'Widget 51' }])
    const t = (await port.get(r.taskId))!
    expect(t).toMatchObject({ threadId: 'thread-1', state: 'in_progress', key: nid(WIDGET, 51), membrane: 'acme' })
    expect(forge.calls.filter((c) => c.op === 'setAssignees').map((c) => c.opts)).toEqual([
      { id: '51', add: ['hex-agent'], remove: [] }
    ])
    // kit-bot stays: Forge never touches anyone else.
    expect(forge.changes.get(WIDGET)!.find((c) => c.ref.id === '51')!.assignees).toEqual(['kit-bot', 'hex-agent'])
    expect(sent[0].threadId).toBe('thread-1')
    expect(sent[0].text).toContain('https://github.com/acme-labs/widget/pull/51')

    // Idempotent: a second assign does not write the assignee again.
    await service.assign({ nodeId: nid(WIDGET, 51), threadId: 'thread-9', prompt: 'carry on' })
    expect(forge.calls.filter((c) => c.op === 'setAssignees')).toHaveLength(1)
    expect((await port.get(r.taskId))!.threadId).toBe('thread-9')

    // Unassign removes what Forge added, only that.
    await service.assign({ nodeId: nid(WIDGET, 51), threadId: null })
    expect(forge.calls.filter((c) => c.op === 'setAssignees').map((c) => c.opts)).toEqual([
      { id: '51', add: ['hex-agent'], remove: [] },
      { id: '51', add: [], remove: ['hex-agent'] }
    ])
    expect((await port.get(r.taskId))!.threadId).toBeNull()
  })

  it('never removes an identity Forge did not add', async () => {
    forge.put(change(WIDGET, 52, { updatedAt: daysAgo(1), assignees: ['hex-agent'] }))
    await service.sync('acme')
    await service.assign({ nodeId: nid(WIDGET, 52), threadId: 'thread-x' })
    await service.assign({ nodeId: nid(WIDGET, 52), threadId: null })
    expect(forge.calls.filter((c) => c.op === 'setAssignees')).toEqual([])
  })

  it('an assignee change on GitHub shows on the next sync; assigned to the identity with no owner → needs-agent', async () => {
    await service.sync('acme')
    now += 120_000
    forge.put(
      change(WIDGET, 50, { updatedAt: new Date(now).toISOString(), assignees: ['hex-agent'], title: 'Stream teeth' })
    )
    now += 60_000
    await service.sync('acme')
    const g = await service.graph('acme')
    expect(g.nodes.find((n) => n.id === nid(WIDGET, 50))?.assignees).toEqual(['hex-agent'])
    const ev = service.events('acme').find((e) => e.type === 'assigned')
    expect(ev).toMatchObject({ nodeId: nid(WIDGET, 50), triage: 'needs-agent', tier: 'rule' })
    const d = await service.digest('acme')
    expect(d.groups[0].nodes[0].node.id).toBe(nid(WIDGET, 50))
  })

  describe('triage config, read per event', () => {
    // An assignment to the identity, synced as one event, on the same service every time.
    async function assignedVerdict(): Promise<string | undefined> {
      now += 120_000
      forge.put(
        change(WIDGET, 50, { updatedAt: new Date(now).toISOString(), assignees: ['hex-agent'], title: 'Stream teeth' })
      )
      now += 60_000
      await service.sync('acme')
      const found = service.events('acme').filter((e) => e.type === 'assigned')
      return found[found.length - 1]?.triage
    }

    it('a config change turns the next verdict with no restart', async () => {
      await service.sync('acme')
      expect(await assignedVerdict()).toBe('needs-agent')
      forge.put(change(WIDGET, 50, { updatedAt: new Date(now).toISOString(), assignees: [], title: 'Stream teeth' }))
      config.triage = { assigned: 'info' }
      now += 60_000
      await service.sync('acme')
      expect(await assignedVerdict()).toBe('info')
    })

    it('a membrane override beats the global one', async () => {
      await service.sync('acme')
      config.triage = { assigned: 'needs-agent' }
      config.membraneTriage = { acme: { assigned: 'info' } }
      expect(await assignedVerdict()).toBe('info')
    })
  })

  it('a merged change turns its task completed within one sync, without a message to the owner thread', async () => {
    await service.sync('acme')
    await service.assign({ nodeId: nid(WIDGET, 50), threadId: 'owner' })
    sent = []
    now += 60_000
    forge.put(
      change(WIDGET, 50, {
        state: 'merged',
        updatedAt: new Date(now).toISOString(),
        closedAt: new Date(now).toISOString()
      })
    )
    now += 60_000
    await service.sync('acme')
    const t = (await port.findByKey(nid(WIDGET, 50)))!
    expect(t.state).toBe('completed')
    expect(t.transientState).toBe('merged into dev')
    // Info events land on the task only: no turn for the owner thread
    expect(sent).toEqual([])
    // The stacked change got base_merged; it is unowned, so info.
    expect(service.events('acme').find((e) => e.type === 'base_merged')).toMatchObject({
      nodeId: nid(WIDGET, 51),
      triage: 'info'
    })
  })

  it('CI red on an owned change: transientState, notification, needs-agent', async () => {
    await service.sync('acme')
    await service.assign({ nodeId: nid(WIDGET, 50), threadId: 'owner' })
    sent = []
    forge.changes.get(WIDGET)!.find((c) => c.ref.id === '50')!.checks = { state: 'failing' }
    forge.checkResults.set(`${WIDGET}#50`, { state: 'failing', failed: ['integration-tests-mcp'] })
    now += 120_000
    await service.sync('acme', 'open')
    const t = (await port.findByKey(nid(WIDGET, 50)))!
    expect(t.transientState).toMatch(/^CI red: integration-tests-mcp/)
    expect(t.status).toMatchObject({ checks: 'failing', failedChecks: ['integration-tests-mcp'] })
    expect(sent.map((s) => s.text)).toEqual([
      '[PR #50] CI check failed: integration-tests-mcp. Run `gh pr checks 50 -R acme-labs/widget` for details.'
    ])
    expect(service.events('acme').find((e) => e.type === 'ci_failed')).toMatchObject({
      triage: 'needs-agent',
      tier: 'rule'
    })
    expect((await service.status('acme')).triage.rule.needsAgent).toBeGreaterThanOrEqual(1)
  })

  it("CI red is left to the owner thread's own PR watch (with ci) on that change", async () => {
    service = make({
      prWatch: {
        list: () => [
          {
            threadKey: 'owner',
            repo: WIDGET,
            target: { kind: 'pr', number: 50 },
            createdAt: 1,
            events: ['ci', 'comments'],
            ciWaiting: true
          }
        ]
      }
    })
    await service.sync('acme')
    await service.assign({ nodeId: nid(WIDGET, 50), threadId: 'owner' })
    sent = []
    forge.changes.get(WIDGET)!.find((c) => c.ref.id === '50')!.checks = { state: 'failing' }
    forge.checkResults.set(`${WIDGET}#50`, { state: 'failing', failed: ['build'] })
    now += 120_000
    await service.sync('acme', 'open')
    expect((await port.findByKey(nid(WIDGET, 50)))!.transientState).toMatch(/^CI red: build/)
    expect(sent).toEqual([])
  })

  it('a PR watch without ci leaves CI red to the forge', async () => {
    service = make({
      prWatch: {
        list: () => [
          {
            threadKey: 'owner',
            repo: WIDGET,
            target: { kind: 'pr', number: 50 },
            createdAt: 1,
            events: ['comments', 'reviews'],
            ciWaiting: false
          }
        ]
      }
    })
    await service.sync('acme')
    await service.assign({ nodeId: nid(WIDGET, 50), threadId: 'owner' })
    sent = []
    forge.changes.get(WIDGET)!.find((c) => c.ref.id === '50')!.checks = { state: 'failing' }
    forge.checkResults.set(`${WIDGET}#50`, { state: 'failing', failed: ['build'] })
    now += 120_000
    await service.sync('acme', 'open')
    expect(sent.filter((s) => s.threadId === 'owner' && /CI/.test(s.text))).toHaveLength(1)
  })

  it('rethink runs Loop 2 on a non-empty digest only, and moves the cursor', async () => {
    const runs: number[] = []
    service = make({ runRethink: async (_m, d) => void runs.push(d.count) })
    await service.sync('acme')
    expect(await service.rethink('acme')).toEqual({ ran: false, count: 0 })
    forge.put(
      change(WIDGET, 50, {
        updatedAt: new Date(now + 60_000).toISOString(),
        reviewers: [{ login: 'jo', state: 'changes_requested' }]
      })
    )
    now += 120_000
    await service.sync('acme')
    expect(await service.rethink('acme')).toEqual({ ran: true, count: 1 })
    expect(await service.rethink('acme')).toEqual({ ran: false, count: 0 })
    expect(runs).toEqual([1])
  })

  const until = async (cond: () => boolean, ms = 3000) => {
    const end = Date.now() + ms
    while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
    return cond()
  }

  it('start() syncs at once when enabled, rescans plans on a file change, and stays idle when disabled', async () => {
    service = make({ backfillDelayMs: 5 })
    service.start()
    expect(await until(() => busEvents.some((e) => e.type === 'forge.updated'))).toBe(true)
    expect(await until(() => forge.calls.some((c) => c.op === 'pageChanges'))).toBe(true)
    const plan = path.join(tmp, 'acme', 'widget', 'plans', 'sprockets.md')
    fs.writeFileSync(plan, '# Sprocket rework\n\nStatus: done\n')
    bus.emit({
      type: 'file.changed',
      timestamp: new Date().toISOString(),
      source: 'files',
      payload: { fullPath: plan }
    })
    expect(await until(() => service.events('acme').some((e) => e.type === 'plan_changed'))).toBe(true)
    expect((await service.search('acme', 'sprocket rework')).nodes[0]).toMatchObject({
      kind: 'plan',
      state: 'done',
      zone: 'past'
    })
    service.stop()

    config = { ...config, enabled: false }
    const calls = forge.calls.length
    const idle = make()
    idle.start()
    await new Promise((r) => setTimeout(r, 50))
    // No membrane sync; only tracked items (the plan's tasks) are read, one by one.
    expect(forge.calls.slice(calls).every((c) => c.op === 'getChange' || c.op === 'getIssue')).toBe(true)
    // The graph says sync is off instead of "syncing" forever.
    expect(await idle.graph('acme')).toMatchObject({ syncing: false, syncOff: true })
    idle.stop()
  })

  it('serves the membrane identity with the graph', async () => {
    await service.sync('acme')
    expect((await service.graph('acme')).identity).toBe('hex-agent')
    config = { ...config, identities: {} }
    expect((await make().graph('acme')).identity).toBe('hex-agent')
  })

  it('makes each plan a work stream related to the items it names; it owns only what is added by hand', async () => {
    const planFile = path.join(tmp, 'acme', 'widget', 'plans', 'sprockets.md')
    const planId = 'plan:acme-org/widget/sprockets.md'
    await service.sync('acme')
    const stream = (await port.findByKey(planId))!
    expect(stream).toMatchObject({ isStream: true, name: 'Sprocket rework', state: 'in_progress', membrane: 'acme' })
    const members = async () =>
      (await Promise.all((await port.get(stream.id))!.childIds.map((id) => port.get(id)))).map((t) => t!.key).sort()
    expect(await members()).toEqual([])
    const node = (g: ForgeGraph, id: string) => g.nodes.find((n) => n.id === id)!
    let g = await service.graph('acme')
    expect(node(g, planId)).toMatchObject({ kind: 'plan', taskId: stream.id })
    expect(node(g, nid(WIDGET, 50))).toMatchObject({ workstreams: [], relatedStreams: [stream.id] })
    expect(node(g, nid(GADGET, 9))).toMatchObject({ workstreams: [], relatedStreams: [stream.id] })
    expect(g.workstreams).toEqual([expect.objectContaining({ id: stream.id, memberCount: 0, relatedCount: 2 })])

    // By hand: #51 and #50 join. Owned wins over related: #50 is no longer listed as related.
    await service.addMember(stream.id, nid(WIDGET, 51))
    await service.addMember(stream.id, nid(WIDGET, 50))
    await service.sync('acme')
    expect(await members()).toEqual([nid(WIDGET, 50), nid(WIDGET, 51)].sort())
    g = await service.graph('acme')
    expect(node(g, nid(WIDGET, 50)).workstreams).toEqual([stream.id])
    expect(node(g, nid(WIDGET, 50))).not.toHaveProperty('relatedStreams')
    expect(g.workstreams[0]).toMatchObject({ memberCount: 2, relatedCount: 1 })

    // The plan drops #50 and names issue #7: #50 stays owned, #7 is related only.
    fs.writeFileSync(planFile, '# Sprocket rework\n\nStatus: in progress\n\nNow only acme-labs/widget#7.\n')
    await service.sync('acme')
    expect(await members()).toEqual([nid(WIDGET, 50), nid(WIDGET, 51)].sort())
    g = await service.graph('acme')
    expect(node(g, nid(WIDGET, 7))).toMatchObject({ workstreams: [], relatedStreams: [stream.id] })
    expect(node(g, nid(GADGET, 9))).not.toHaveProperty('relatedStreams')

    // The plan file goes: the stream with its hand-added members stays, related to nothing.
    fs.rmSync(planFile)
    await service.sync('acme')
    expect(await members()).toEqual([nid(WIDGET, 50), nid(WIDGET, 51)].sort())
    expect((await port.get(stream.id))!.isStream).toBe(true)
    expect((await service.graph('acme')).nodes.some((n) => n.relatedStreams)).toBe(false)
  })

  it('a change or issue has one owning epic and a sub-epic one parent: every add path moves it; task-only items may sit in several', async () => {
    await service.sync('acme')
    const a = await service.createStream('acme', 'Alpha')
    const b = await service.createStream('acme', 'Beta')
    const c = await service.createStream('acme', 'Gamma')
    const owners = async (id: string) => (await service.graph('acme')).nodes.find((n) => n.id === id)!.workstreams

    await service.addMember(a.id, nid(WIDGET, 50), 'acme')
    await service.addMember(b.id, nid(WIDGET, 50), 'acme')
    expect(await owners(nid(WIDGET, 50))).toEqual([b.id])

    // Merging moves it again; the TaskPort itself enforces it too.
    await service.addMember(c.id, nid(WIDGET, 51), 'acme')
    await service.mergeStreams(b.id, c.id, 'acme')
    expect(await owners(nid(WIDGET, 50))).toEqual([c.id])
    const t51 = (await port.findByKey(nid(WIDGET, 51)))!
    await port.addToStream(a.id, t51.id)
    expect(await owners(nid(WIDGET, 51))).toEqual([a.id])

    // A sub-epic moves to its new parent (one parent); a task-only item keeps every stream it is in.
    const sub = await service.createStream('acme', 'Sub', a.id)
    await port.addToStream(c.id, sub.id)
    expect((await port.get(sub.id))!.parentIds).toEqual([c.id])
    const task = await port.service.create({ name: 'Loose task', membrane: 'acme', sourceThreadId: 't' })
    await port.addToStream(a.id, task.id)
    await port.addToStream(c.id, task.id)
    expect(await owners(`task:${task.id}`)).toEqual(expect.arrayContaining([a.id, c.id]))
  })

  it('supersede: a PR retires a planned task ("Opened as"), and takes its stream only when it has none', async () => {
    await service.sync('acme')
    const s = await service.createStream('acme', 'Slice 2')
    const other = await service.createStream('acme', 'Other')
    const planned = async (name: string) => {
      const t = await port.service.create({ name, membrane: 'acme', sourceThreadId: 't' })
      await port.addToStream(s.id, t.id)
      return t
    }
    const owners = async (id: string) => (await service.graph('acme')).nodes.find((n) => n.id === id)!.workstreams

    // #50 is in no stream: it joins the task's.
    const t1 = await planned('PR 2.1 · widget · teeth')
    expect(await service.supersede('acme', `task:${t1.id}`, nid(WIDGET, 50), 'same work')).toEqual({
      taskId: t1.id,
      streamId: s.id
    })
    expect(await port.get(t1.id)).toMatchObject({ state: 'cancelled', transientState: `Opened as ${WIDGET}#50` })
    expect(await owners(nid(WIDGET, 50))).toEqual([s.id])

    // #51 already has a stream: it stays there.
    await service.addMember(other.id, nid(WIDGET, 51), 'acme')
    const t2 = await planned('PR 2.2 · widget · ratio')
    expect(await service.supersede('acme', `task:${t2.id}`, nid(WIDGET, 51), 'same work')).toEqual({ taskId: t2.id })
    expect(await owners(nid(WIDGET, 51))).toEqual([other.id])

    // Refused: a node that is not a task, a task no longer planned, a `by` that is not a PR.
    const t3 = await planned('PR 2.3')
    await expect(service.supersede('acme', nid(WIDGET, 7), nid(WIDGET, 50), 'x')).rejects.toMatchObject({ status: 400 })
    await expect(service.supersede('acme', `task:${t1.id}`, nid(WIDGET, 50), 'x')).rejects.toMatchObject({
      status: 400
    })
    await expect(service.supersede('acme', `task:${t3.id}`, nid(WIDGET, 7), 'x')).rejects.toMatchObject({
      status: 400
    })
    expect(await port.get(t3.id)).toMatchObject({ state: 'pending' })
  })

  it('depend: a depends-on edge between nodes or streams counts at once; refuses self, unknown ends and cycles', async () => {
    await service.sync('acme')
    const first = await service.createStream('acme', 'Slice 1')
    const next = await service.createStream('acme', 'Slice 2')
    busEvents = []
    const dep = { from: nid(WIDGET, 7), to: nid(WIDGET, 50) }
    expect(await service.depend('acme', { ...dep, reason: 'needs the teeth', source: 'user' })).toMatchObject({
      ...dep,
      kind: 'depends-on',
      accepted: true,
      reason: 'needs the teeth'
    })
    expect(busEvents.map((e) => e.type)).toContain('forge.updated')
    // Idempotent: the edge already there is returned
    expect(await service.depend('acme', { ...dep, reason: 'again', source: 'rethink' })).toMatchObject({
      reason: 'needs the teeth'
    })
    expect((await port.listRelated('acme')).filter((e) => e.kind === 'depends-on')).toHaveLength(1)
    const served = async () => (await service.graph('acme')).edges.filter((e) => e.kind === 'depends-on')
    expect(await served()).toEqual([
      expect.objectContaining({ ...dep, dashed: false, source: 'user', reason: 'needs the teeth' })
    ])

    // Stream ends: served while both streams show
    await service.depend('acme', { from: next.id, to: first.id, reason: 'one after the other', source: 'rethink' })
    await service.depend('acme', { from: first.id, to: nid(WIDGET, 51), reason: 'x', source: 'user' })
    expect((await served()).map((e) => `${e.from} → ${e.to}`)).toEqual(
      expect.arrayContaining([`${next.id} → ${first.id}`, `${first.id} → ${nid(WIDGET, 51)}`])
    )

    // Refused: itself, an end the membrane does not hold, a cycle
    const refused = (from: string, to: string, status = 400) =>
      expect(service.depend('acme', { from, to, reason: 'x', source: 'user' })).rejects.toMatchObject({ status })
    await refused(nid(WIDGET, 7), nid(WIDGET, 7))
    await refused(nid(WIDGET, 7), nid(WIDGET, 999))
    await refused('task://nope', nid(WIDGET, 7))
    // A loop is a conflict with what is there: 409, and it names the path back
    await refused(nid(WIDGET, 50), nid(WIDGET, 7), 409)
    await refused(nid(WIDGET, 51), next.id, 409) // 51 ← first ← next
    await expect(
      service.depend('acme', { from: nid(WIDGET, 50), to: nid(WIDGET, 7), reason: 'x', source: 'user' })
    ).rejects.toThrow(/would close a loop/)

    // It counts in blocked: #7 waits on the open #50
    await service.addMember(next.id, nid(WIDGET, 7), 'acme')
    const progress = async () => (await service.graph('acme')).workstreams.find((w) => w.id === next.id)!.progress
    expect(await progress()).toMatchObject({ total: 1, blocked: 1 })

    expect(await service.deleteEdge(dep.from, dep.to, 'depends-on', 'acme')).toBe(true)
    expect((await served()).some((e) => e.from === dep.from)).toBe(false)
    // Slice 2 still depends on Slice 1, but Slice 1 holds no open leaf: nothing left to wait for
    expect(await progress()).toMatchObject({ total: 1, blocked: 0 })
  })

  it('migrates plan-added members to related, and keeps one owner per item (the first epic by name)', async () => {
    const planId = 'plan:acme-org/widget/sprockets.md'
    await service.sync('acme')
    const plan = (await port.findByKey(planId))!
    const zeta = await service.createStream('acme', 'Zeta')
    const alpha = await service.createStream('acme', 'Alpha')
    // Data as an older build left it: the plan added #50 and gadget#9; #51 was put in two epics by hand.
    for (const id of [nid(WIDGET, 50), nid(GADGET, 9)]) await service.addMember(plan.id, id, 'acme')
    await service.addMember(zeta.id, nid(WIDGET, 51), 'acme')
    const t51 = (await port.findByKey(nid(WIDGET, 51)))!
    await port.store.addLink(alpha.id, t51.id)
    await port.store.addLink(plan.id, t51.id)
    const file = path.join(tmp, 'data', 'forge', 'acme', 'state.json')
    const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...prev,
        planLinks: { [planId]: { named: [nid(WIDGET, 50), nid(GADGET, 9)], linked: [nid(WIDGET, 50), nid(GADGET, 9)] } }
      })
    )

    now += 120_000
    await service.sync('acme')
    const g = await service.graph('acme')
    const node = (id: string) => g.nodes.find((n) => n.id === id)!
    expect(node(nid(WIDGET, 50))).toMatchObject({ workstreams: [], relatedStreams: [plan.id] })
    expect(node(nid(GADGET, 9))).toMatchObject({ workstreams: [], relatedStreams: [plan.id] })
    // #51: Alpha < Sprocket rework < Zeta by name, so Alpha keeps it.
    expect(node(nid(WIDGET, 51)).workstreams).toEqual([alpha.id])
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).not.toHaveProperty('planLinks')
    const counts = Object.fromEntries(g.workstreams.map((w) => [w.name, [w.memberCount, w.relatedCount]]))
    expect(counts).toEqual({ Alpha: [1, 0], Zeta: [0, 0], 'Sprocket rework': [0, 2] })

    // Idempotent: a second sync changes nothing.
    const before = JSON.stringify((await service.graph('acme')).nodes.map((n) => [n.id, n.workstreams]))
    now += 120_000
    await service.sync('acme')
    expect(JSON.stringify((await service.graph('acme')).nodes.map((n) => [n.id, n.workstreams]))).toBe(before)
  })

  it('a plan that names no item, or is done, makes no stream; it stays a plan node', async () => {
    const dir = path.join(tmp, 'acme', 'widget', 'plans')
    fs.writeFileSync(path.join(dir, 'idea.md'), '# Loose idea\n\nNothing tracked yet.\n')
    fs.writeFileSync(path.join(dir, 'shipped.md'), '# Shipped\n\nStatus: done\n\nLanded as acme-labs/widget#51.\n')
    await service.sync('acme')
    const g = await service.graph('acme')
    expect(g.workstreams.map((w) => w.name)).toEqual(['Sprocket rework'])
    expect(g.workstreams[0]).toMatchObject({
      plan: 'plan:acme-org/widget/sprockets.md',
      memberCount: 0,
      relatedCount: 2
    })
    for (const id of ['plan:acme-org/widget/idea.md', 'plan:acme-org/widget/shipped.md']) {
      expect(g.nodes.find((n) => n.id === id)).toMatchObject({ kind: 'plan' })
      expect((await port.findByKey(id))?.isStream ?? false).toBe(false)
    }
  })

  it('a plan stream that stops qualifying with only plan links stops being a stream; a child stream keeps one', async () => {
    const dir = path.join(tmp, 'acme', 'widget', 'plans')
    fs.writeFileSync(path.join(dir, 'gears.md'), '# Gears\n\nCovers acme-labs/widget#51.\n')
    await service.sync('acme')
    const sprockets = (await port.findByKey('plan:acme-org/widget/sprockets.md'))!
    const gears = (await port.findByKey('plan:acme-org/widget/gears.md'))!
    expect(gears.isStream).toBe(true)
    const sub = await service.createStream('acme', 'Sprocket follow-ups', sprockets.id)
    const handMade = await service.createStream('acme', 'Hand-made, empty')

    fs.writeFileSync(path.join(dir, 'gears.md'), '# Gears\n\nNo items any more.\n')
    fs.writeFileSync(path.join(dir, 'sprockets.md'), '# Sprocket rework\n\nStatus: done\n')
    await service.sync('acme')
    const g = await service.graph('acme')
    // Gears had only what its plan added: a plain plan task again, still on its plan node.
    expect(await port.get(gears.id)).toMatchObject({ isStream: false, childIds: [] })
    expect(g.nodes.find((n) => n.id === 'plan:acme-org/widget/gears.md')).toMatchObject({ taskId: gears.id })
    // Sprockets keeps its child stream, so it stays (without the plan's items); hand-made streams are never touched.
    expect(await port.get(sprockets.id)).toMatchObject({ isStream: true, childIds: [sub.id] })
    expect(g.workstreams.map((w) => w.id).sort()).toEqual([sprockets.id, sub.id, handMade.id].sort())
  })

  it('a plan stream placed in the goal tree stays a node when its plan stops naming items', async () => {
    const dir = path.join(tmp, 'acme', 'widget', 'plans')
    fs.writeFileSync(path.join(dir, 'gears.md'), '# Gears\n\nCovers acme-labs/widget#51.\n')
    await service.sync('acme')
    const gears = (await port.findByKey('plan:acme-org/widget/gears.md'))!
    const goal = await service.createStream('acme', 'Goal: ship')
    await service.setStreamParent(gears.id, goal.id, 'acme')

    fs.writeFileSync(path.join(dir, 'gears.md'), '# Gears\n\nNo items any more.\n')
    await service.sync('acme')
    expect(await port.get(gears.id)).toMatchObject({ isStream: true })
    const g = await service.graph('acme')
    expect(g.workstreams.find((w) => w.id === gears.id)).toMatchObject({ parentId: goal.id })
  })

  it('archived hides a stream from the graph (unless asked for), and a plan sync never brings it back', async () => {
    const planId = 'plan:acme-org/widget/sprockets.md'
    await service.sync('acme')
    const stream = (await port.findByKey(planId))!
    const archived = await service.setStreamStatus(stream.id, 'archived', 'acme')
    expect(archived).toMatchObject({ status: 'archived' })
    let g = await service.graph('acme')
    expect(g.workstreams).toEqual([])
    expect(g.nodes.find((n) => n.id === nid(WIDGET, 50))).not.toHaveProperty('relatedStreams')
    const all = await service.graph('acme', { archived: true })
    expect(all.workstreams).toEqual([expect.objectContaining({ id: stream.id, status: 'archived' })])
    expect(all.nodes.find((n) => n.id === nid(WIDGET, 50))!.relatedStreams).toEqual([stream.id])

    // The plan now names #51 too: an archived stream stays archived and owns nothing.
    fs.writeFileSync(
      path.join(tmp, 'acme', 'widget', 'plans', 'sprockets.md'),
      '# Sprocket rework\n\nStatus: in progress\n\nCovers acme-labs/widget#50 and acme-labs/widget#51.\n'
    )
    await service.sync('acme')
    expect(await port.get(stream.id)).toMatchObject({ state: 'cancelled', isStream: true, childIds: [] })

    // Brought back as paused: it shows again, related to what the plan names, and stays paused.
    expect(await service.setStreamStatus(stream.id, 'paused', 'acme')).toMatchObject({ status: 'paused' })
    now += 120_000
    await service.sync('acme')
    g = await service.graph('acme')
    expect(g.workstreams.map((w) => [w.id, w.status])).toEqual([[stream.id, 'paused']])
    expect(g.nodes.find((n) => n.id === nid(WIDGET, 51))).toMatchObject({
      workstreams: [],
      relatedStreams: [stream.id]
    })
  })

  it('pauses an item: its task is made when missing, sync leaves it paused, resume brings it back', async () => {
    await service.sync('acme')
    const issue7 = nid(WIDGET, 7)
    expect(await service.setPaused('acme', issue7, true)).toMatchObject({ id: issue7, paused: true })
    const task = (await port.findByKey(issue7))!
    expect(task.state).toBe('paused')

    // An update on the forge does not move a paused item on.
    forge.put(issue(WIDGET, 7, { updatedAt: daysAgo(0), title: 'Renamed' }))
    now += 120_000
    await service.sync('acme')
    expect((await port.get(task.id))!.state).toBe('paused')
    expect((await service.graph('acme')).nodes.find((n) => n.id === issue7)).toMatchObject({ paused: true })

    const resumed = await service.setPaused('acme', issue7, false)
    expect(resumed).not.toHaveProperty('paused')
    expect((await port.get(task.id))!.state).toBe('pending')

    // Merged work (even with no task yet) and plans have nothing to pause.
    forge.put(change(WIDGET, 51, { state: 'merged', updatedAt: daysAgo(0), closedAt: daysAgo(0) }))
    now += 120_000
    await service.sync('acme', 'all')
    await expect(service.setPaused('acme', nid(WIDGET, 51), true)).rejects.toThrow(/nothing to pause/)
    expect(await port.findByKey(nid(WIDGET, 51))).toBeUndefined()
    await expect(service.setPaused('acme', 'plan:acme-org/widget/sprockets.md', true)).rejects.toThrow(/epic/)
  })

  it("a plan's Status line sets its epic's status once; after that the status is the user's", async () => {
    const dir = path.join(tmp, 'acme', 'widget', 'plans')
    fs.writeFileSync(path.join(dir, 'gears.md'), '# Gears\n\nCovers acme-labs/widget#51.\n')
    await service.sync('acme')
    const status = async () =>
      Object.fromEntries((await service.graph('acme')).workstreams.map((w) => [w.name, w.status]))
    // "Status: in progress" → active; no Status line → planned.
    expect(await status()).toEqual({ 'Sprocket rework': 'active', Gears: 'planned' })
    const sprockets = (await port.findByKey('plan:acme-org/widget/sprockets.md'))!
    const gears = (await port.findByKey('plan:acme-org/widget/gears.md'))!

    // The user's status holds through plan edits, syncs and an assigned thread.
    await service.setStreamStatus(sprockets.id, 'planned', 'acme')
    await service.setStreamStatus(gears.id, 'paused', 'acme')
    fs.writeFileSync(path.join(dir, 'gears.md'), '# Gears\n\nStatus: in progress\n\nCovers acme-labs/widget#51.\n')
    await service.assign({ membrane: 'acme', nodeId: 'plan:acme-org/widget/sprockets.md', threadId: 'thread-1' })
    now += 120_000
    await service.sync('acme')
    expect(await status()).toEqual({ 'Sprocket rework': 'planned', Gears: 'paused' })
    expect(await port.get(gears.id)).toMatchObject({ state: 'paused' })

    // Done in the plan, with no members: no longer a stream.
    fs.writeFileSync(path.join(dir, 'gears.md'), '# Gears\n\nStatus: done\n\nCovers acme-labs/widget#51.\n')
    now += 120_000
    await service.sync('acme')
    expect(await port.get(gears.id)).toMatchObject({ isStream: false })
    expect(await status()).toEqual({ 'Sprocket rework': 'planned' })

    // A completed stream counts as archived.
    await port.setState(sprockets.id, 'completed')
    expect(await status()).toEqual({})
    expect((await service.streams('acme', { archived: true })).map((w) => w.status)).toEqual(['archived'])
    await expect(service.setStreamStatus(sprockets.id, 'done' as never, 'acme')).rejects.toMatchObject({ status: 400 })
  })

  it('renames, nests, merges and lists epics', async () => {
    await service.sync('acme')
    const plan = (await port.findByKey('plan:acme-org/widget/sprockets.md'))!
    const a = await service.createStream('acme', 'Alpha')
    const b = await service.createStream('acme', 'Beta')
    const child = await service.createStream('acme', 'Beta child', b.id)
    await service.addMember(b.id, nid(WIDGET, 51), 'acme')
    await service.addMember(b.id, nid(WIDGET, 50), 'acme')

    expect(await service.renameStream(a.id, '  Alpha prime ', 'acme')).toMatchObject({ name: 'Alpha prime' })
    await expect(service.renameStream(a.id, ' ', 'acme')).rejects.toMatchObject({ status: 400 })

    expect(await service.setStreamParent(a.id, plan.id, 'acme')).toMatchObject({ parentId: plan.id })
    expect(await service.setStreamParent(a.id, null, 'acme')).not.toHaveProperty('parentId')
    await expect(service.setStreamParent(a.id, a.id, 'acme')).rejects.toMatchObject({ status: 400 })

    await expect(service.mergeStreams(b.id, child.id, 'acme')).rejects.toMatchObject({ status: 400 })
    expect(await service.mergeStreams(b.id, a.id, 'acme')).toEqual({ members: 2, streams: 1 })
    const epics = await service.epics('acme')
    const alpha = epics.find((e) => e.id === a.id)!
    expect(alpha.members.map((x) => x.id).sort()).toEqual([nid(WIDGET, 50), nid(WIDGET, 51)].sort())
    expect(alpha.members.find((x) => x.id === nid(WIDGET, 50))!.title).toBe('Stream teeth')
    expect(epics.find((e) => e.id === child.id)).toMatchObject({ parentId: a.id })
    expect(epics.find((e) => e.id === b.id)).toMatchObject({ status: 'archived', members: [] })
    expect(epics.find((e) => e.id === plan.id)).toMatchObject({ plan: 'plan:acme-org/widget/sprockets.md' })
    expect(busEvents.filter((e) => e.type === 'forge.updated').length).toBeGreaterThan(5)
  })

  it('follows a reassignment made outside Forge with the forge assignee', async () => {
    service.start()
    await service.sync('acme')
    const t = await port.ensureTask(nid(WIDGET, 7), { name: 'Issue 7', membrane: 'acme', kind: 'issue' })
    const reassigned = (newThreadId: string | null) =>
      bus.emit({
        type: 'task.reassigned',
        timestamp: new Date().toISOString(),
        source: 'tasks',
        payload: { taskId: t.id, taskName: t.name, threadId: newThreadId, sourceThreadId: 'th-mcp', newThreadId }
      })
    reassigned('th-mcp')
    const writes = () => forge.calls.filter((c) => c.op === 'setAssignees').map((c) => c.opts)
    expect(await until(() => writes().length === 1)).toBe(true)
    expect(writes()).toEqual([{ id: '7', add: ['hex-agent'], remove: [] }])
    expect((await port.get(t.id))!.state).toBe('in_progress')
    reassigned(null)
    expect(await until(() => writes().length === 2)).toBe(true)
    expect(writes()[1]).toEqual({ id: '7', add: [], remove: ['hex-agent'] })
    // Forge's own writes (source 'forge') are not echoed.
    await port.setThread(t.id, 'th-x')
    await new Promise((r) => setTimeout(r, 30))
    expect(writes()).toHaveLength(2)
  })

  it('auto-links a change a subagent or a PR watch works on to that thread when nobody owns it', async () => {
    const widgetDir = path.join(tmp, 'acme', 'widget')
    service = make({
      overlayPollMs: 20,
      subagents: {
        list: async () => [{ key: 'sub-1', label: 'fix', parentThreadId: 'parent-1', cwd: widgetDir, startedAt: 1 }]
      },
      branchOf: async () => 'feat/50',
      prWatch: {
        list: () => [
          {
            threadKey: 'th-ci',
            repo: WIDGET,
            target: { kind: 'pr', number: 51 },
            createdAt: 1,
            events: ['ci'],
            ciWaiting: true
          }
        ]
      }
    })
    await service.sync('acme')
    const owned = await port.ensureTask(nid(GADGET, 9), { name: 'G9', membrane: 'acme', kind: 'change' })
    await port.setThread(owned.id, 'someone')
    service.start()
    const ownerOf = async (id: string) => (await port.findByKey(id))?.threadId
    const done = async () =>
      (await ownerOf(nid(WIDGET, 50))) === 'parent-1' && (await ownerOf(nid(WIDGET, 51))) === 'th-ci'
    const end = Date.now() + 3000
    while (!(await done()) && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
    expect(await done()).toBe(true)
    expect(await ownerOf(nid(GADGET, 9))).toBe('someone')
    expect((await port.findByKey(nid(WIDGET, 50)))!.state).toBe('in_progress')
    expect(
      forge.calls
        .filter((c) => c.op === 'setAssignees')
        .map((c) => (c.opts as { id: string }).id)
        .sort()
    ).toEqual(['50', '51'])
  })

  /** Two membranes that both sync GADGET. */
  function twoOverGadget(extra: Partial<ForgeServiceDeps> = {}) {
    const ms = [
      { id: 'acme', workspaceIds: ['acme-org'] },
      { id: 'beta', workspaceIds: [] }
    ]
    scope = { ...scope, getMembrane: (id) => ms.find((m) => m.id === id), listMembranes: () => ms }
    config = { ...config, repos: { acme: [GADGET], beta: [GADGET] } }
    service = make(extra)
  }
  const watching = (threadKey: string): Partial<ForgeServiceDeps> => ({
    prWatch: {
      list: () => [
        { threadKey, repo: GADGET, target: { kind: 'pr', number: 9 }, createdAt: 1, events: ['ci'], ciWaiting: false }
      ]
    }
  })
  const updated = () => busEvents.filter((e) => e.type === 'forge.updated').length
  const assigneeWrites = () => forge.calls.filter((c) => c.op === 'setAssignees').length

  it('never claims an item whose task another membrane holds with an owner: one auto-link, then quiet', async () => {
    const linked: string[] = []
    twoOverGadget({ ...watching('th-ci'), overlayPollMs: 20, log: (m) => m.startsWith('auto-link') && linked.push(m) })
    await service.sync('acme')
    await service.sync('beta')
    service.start()
    expect(await until(() => linked.length > 0)).toBe(true)
    const passes = async () => (await service.status('acme')).work.overlayRuns
    const morePasses = async (n: number) => {
      const end = (await passes()) + n
      while ((await passes()) < end) await new Promise((r) => setTimeout(r, 10))
    }
    await morePasses(2)
    const events = updated()
    await morePasses(4)
    expect(linked).toHaveLength(1)
    expect(updated()).toBe(events)
    expect(assigneeWrites()).toBe(1)
    // The task is in one membrane; the other must not claim it either.
    for (const m of ['acme', 'beta']) expect((await service.overlay(m)).claims).toEqual([])
  })

  it('an assign that changes nothing writes nothing and emits nothing', async () => {
    await service.sync('acme')
    const nodeId = nid(WIDGET, 50)
    const taskEvents: BusEvent[] = []
    bus.on('task.*', (e) => {
      taskEvents.push(e)
    })
    const file = path.join(tmp, 'data', 'forge', 'acme', 'state.json')
    const stamp = () => fs.statSync(file, { bigint: true }).mtimeNs
    const counts = () => [updated(), assigneeWrites(), taskEvents.length, stamp()]
    for (const threadId of ['owner', null]) {
      const before = updated()
      await service.assign({ membrane: 'acme', nodeId, threadId })
      expect(updated()).toBe(before + 1)
      const settled = counts()
      await service.assign({ membrane: 'acme', nodeId, threadId })
      expect(counts()).toEqual(settled)
    }
  })

  it('rebuilds the overlay graph when its inputs change, and only then', async () => {
    await service.sync('acme')
    const builds = async () => (await service.status('acme')).work.graphBuilds
    const overlayBuilds = async () => {
      const before = await builds()
      const o = await service.overlay('acme')
      return { built: (await builds()) - before, o }
    }
    expect((await overlayBuilds()).built).toBe(1)
    expect((await overlayBuilds()).built).toBe(0)

    // A task change: the new owner shows.
    const t = await port.ensureTask(nid(WIDGET, 7), { name: 'Issue 7', membrane: 'acme', kind: 'issue' })
    await port.setThread(t.id, 'owner')
    const owned = await overlayBuilds()
    expect(owned.built).toBe(1)
    expect(owned.o.overlays.map((x) => x.nodeId)).toEqual([nid(WIDGET, 7)])
    expect((await overlayBuilds()).built).toBe(0)

    // A repo sync.
    now += 120_000
    forge.put(change(WIDGET, 52, { updatedAt: new Date(now).toISOString() }))
    await service.sync('acme')
    expect((await overlayBuilds()).built).toBe(1)
    expect((await overlayBuilds()).built).toBe(0)

    // The trusted author list: the issue's author leaves it, and its node goes.
    config = { ...config, trustedAuthors: { acme: ['alex-dev'] } }
    const narrowed = await overlayBuilds()
    expect(narrowed.built).toBe(1)
    expect(narrowed.o.overlays).toEqual([])
  })

  it('a repo two membranes sync: each logs its events and tells its own owner threads', async () => {
    const ms = [
      { id: 'acme', workspaceIds: ['acme-org'] },
      { id: 'beta', workspaceIds: [] }
    ]
    scope = { ...scope, getMembrane: (id) => ms.find((m) => m.id === id), listMembranes: () => ms }
    config = { ...config, repos: { acme: [GADGET], beta: [GADGET] } }
    service = make()
    await service.sync('acme')
    await service.sync('beta')
    await service.assign({ membrane: 'beta', nodeId: nid(GADGET, 9), threadId: 'beta-owner' })
    sent = []
    now += 120_000
    forge.changes.get(GADGET)!.find((c) => c.ref.id === '9')!.checks = { state: 'failing' }
    forge.checkResults.set(`${GADGET}#9`, { state: 'failing', failed: ['build'] })
    now += 60_000
    await service.sync('acme')
    await service.sync('beta')
    const red = (m: string) => service.events(m).filter((e) => e.type === 'ci_failed' && e.nodeId === nid(GADGET, 9))
    expect(red('acme')).toHaveLength(1)
    expect(red('beta')).toHaveLength(1)
    expect(sent).toEqual([
      {
        threadId: 'beta-owner',
        text: '[PR #9] CI check failed: build. Run `gh pr checks 9 -R acme-labs/gadget` for details.'
      }
    ])
  })

  it('an assignment made while a sync runs keeps its marker in state.json', async () => {
    await service.sync('acme')
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let held = false
    const planId = 'plan:acme-org/widget/sprockets.md'
    const find = port.findByKey.bind(port)
    port.findByKey = async (key) => {
      if (key === planId && !held) {
        held = true
        await gate
      }
      return find(key)
    }
    // Plan links an older build left: this sync migrates them and drops them from state.json.
    const file = path.join(tmp, 'data', 'forge', 'acme', 'state.json')
    const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ ...prev, planLinks: { [planId]: { named: [], linked: [] } } }))
    now += 120_000
    const syncing = service.sync('acme')
    expect(await until(() => held)).toBe(true)
    await service.assign({ membrane: 'acme', nodeId: nid(WIDGET, 50), threadId: 'owner' })
    release()
    await syncing
    const after = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(after.assignedByForge).toEqual({ [nid(WIDGET, 50)]: 'hex-agent' })
    expect(after).not.toHaveProperty('planLinks')
  })

  it('a stream of one membrane takes no members or child streams through another', async () => {
    const ms = [
      { id: 'acme', workspaceIds: ['acme-org'] },
      { id: 'beta', workspaceIds: [] }
    ]
    scope = { ...scope, getMembrane: (id) => ms.find((m) => m.id === id), listMembranes: () => ms }
    config = { ...config, repos: { acme: [WIDGET, GADGET], beta: [WIDGET] } }
    service = make()
    await service.sync('acme')
    await service.sync('beta')
    const stream = await service.createStream('acme', 'Gears')
    await expect(service.addMember(stream.id, nid(WIDGET, 50), 'beta')).rejects.toMatchObject({ status: 404 })
    await expect(service.removeMember(stream.id, nid(WIDGET, 50), 'beta')).rejects.toMatchObject({ status: 404 })
    await expect(service.createStream('beta', 'Sub', stream.id)).rejects.toMatchObject({ status: 404 })
    expect((await port.get(stream.id))!.childIds).toEqual([])
    expect(await service.addMember(stream.id, nid(WIDGET, 50), 'acme')).toMatchObject({ taskId: expect.any(String) })
  })

  describe('routes', () => {
    const app = () => {
      const a = express()
      a.use(createForgeRouter(service, (_req, _res, next) => next()))
      return a
    }

    it('serve the graph, search, overlay, sync, status and validate input', async () => {
      const a = app()
      expect((await request(a).get('/api/forge')).status).toBe(400)
      expect((await request(a).get('/api/forge?membrane=nope')).status).toBe(404)
      const s = await request(a).post('/api/forge/sync?membrane=acme')
      expect(s.status).toBe(200)
      expect(s.body).toMatchObject({ membrane: 'acme', changed: true })
      const g = await request(a).get('/api/forge?membrane=acme')
      expect(g.status).toBe(200)
      expect(g.body.nodes.length).toBeGreaterThan(3)
      expect((await request(a).get(`/api/forge?membrane=acme&since=garbage`)).status).toBe(400)
      expect(
        (await request(a).get('/api/forge/search?membrane=acme&q=teeth')).body.nodes.map((n: { id: string }) => n.id)
      ).toEqual([nid(WIDGET, 50)])
      expect((await request(a).get('/api/forge/search?membrane=acme')).status).toBe(400)
      const ov = await request(a).get('/api/forge/overlay?membrane=acme')
      expect(ov.body).toEqual({ overlays: [], unmatched: [], claims: [] })
      const st = await request(a).get('/api/forge/status?membrane=acme')
      expect(st.body).toMatchObject({ membrane: 'acme', identity: 'hex-agent', plans: 1 })
      expect(st.body.repos.map((r: { repo: string }) => r.repo)).toEqual([WIDGET, GADGET])
      expect((await request(a).post('/api/forge/rethink?membrane=acme')).status).toBe(501)
    })

    it('assign, views, streams, members and suggested edges', async () => {
      const a = app()
      await request(a).post('/api/forge/sync?membrane=acme')
      expect((await request(a).post('/api/forge/assign').send({})).status).toBe(400)
      expect(
        (
          await request(a)
            .post('/api/forge/assign')
            .send({ nodeId: nid(WIDGET, 7) })
        ).status
      ).toBe(400)
      expect(
        (
          await request(a)
            .post('/api/forge/assign')
            .send({ nodeId: 'github:github.com/acme-labs/widget#999', threadId: 't' })
        ).status
      ).toBe(404)
      const as = await request(a)
        .post('/api/forge/assign')
        .send({ nodeId: nid(WIDGET, 7), threadId: 'thread-7', prompt: 'look at this' })
      expect(as.status).toBe(200)
      expect(as.body).toMatchObject({ threadId: 'thread-7' })
      expect(sent).toEqual([{ threadId: 'thread-7', text: 'look at this' }])
      const ov = await request(a).get('/api/forge/overlay?membrane=acme')
      expect(ov.body.overlays).toEqual([
        {
          nodeId: nid(WIDGET, 7),
          thread: { id: 'thread-7', label: 'Thread thread-7', status: 'working' },
          subagents: [],
          waitingOn: null
        }
      ])

      expect((await request(a).get('/api/forge/views?membrane=acme')).body.views).toEqual([
        { id: 'all', membrane: 'acme', title: 'All repos', repos: [], filters: {} }
      ])
      const put = await request(a)
        .put('/api/forge/views?membrane=acme')
        .send({ views: [{ id: 'mine', title: 'Mine', repos: [WIDGET], filters: { authors: ['alex-dev'] } }] })
      expect(put.body.views).toEqual([
        { id: 'mine', membrane: 'acme', title: 'Mine', repos: [WIDGET], filters: { authors: ['alex-dev'] } }
      ])
      const viewed = await request(a).get('/api/forge?membrane=acme&view=mine')
      expect(viewed.body.nodes.every((n: { repo?: string }) => !n.repo || n.repo === WIDGET)).toBe(true)
      expect((await request(a).get('/api/forge?membrane=acme&view=nope')).status).toBe(404)
      expect((await request(a).put('/api/forge/views?membrane=acme').send({ views: 'x' })).status).toBe(400)

      const st = await request(a).post('/api/forge/streams').send({ membrane: 'acme', name: 'Plan 20' })
      expect(st.status).toBe(201)
      expect(st.body).toMatchObject({ name: 'Plan 20', membrane: 'acme', memberCount: 0 })
      const add = await request(a)
        .post(`/api/forge/streams/${encodeURIComponent(st.body.id)}/members`)
        .send({ nodeId: nid(WIDGET, 50) })
      expect(add.status).toBe(200)
      const g = await request(a).get('/api/forge?membrane=acme')
      // Beside the plan's own stream (the fixture plan names #50 and gadget#9: related, not members;
      // #50 owned by Plan 20 stays related to it).
      expect(g.body.workstreams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: st.body.id, memberCount: 1, relatedCount: 0 }),
          expect.objectContaining({ name: 'Sprocket rework', memberCount: 0, relatedCount: 2 })
        ])
      )
      const plan = g.body.workstreams.find((w: { name: string }) => w.name === 'Sprocket rework')
      expect(g.body.nodes.find((n: { id: string }) => n.id === nid(WIDGET, 50))).toMatchObject({
        workstreams: [st.body.id],
        relatedStreams: [plan.id]
      })
      expect(
        (
          await request(a)
            .delete(`/api/forge/streams/${encodeURIComponent(st.body.id)}/members`)
            .send({ nodeId: nid(WIDGET, 50) })
        ).status
      ).toBe(200)
      expect(
        (
          await request(a)
            .delete(`/api/forge/streams/${encodeURIComponent(st.body.id)}/members`)
            .send({ nodeId: nid(WIDGET, 50) })
        ).status
      ).toBe(404)
      expect(
        (
          await request(a)
            .post('/api/forge/streams/nope/members')
            .send({ nodeId: nid(WIDGET, 50) })
        ).status
      ).toBe(404)

      // Status: archived is gone from the graph, back with ?archived=1; any other status brings it back.
      expect(st.body).toMatchObject({ status: 'planned' })
      const arch = `/api/forge/streams/${encodeURIComponent(st.body.id)}/status`
      expect((await request(a).post(arch).send({ membrane: 'acme', status: 'done' })).status).toBe(400)
      expect((await request(a).post(arch).send({ membrane: 'acme' })).status).toBe(400)
      const archived = await request(a).post(arch).send({ membrane: 'acme', status: 'archived' })
      expect(archived.body).toMatchObject({ id: st.body.id, status: 'archived' })
      const ids = async (q = '') =>
        (await request(a).get(`/api/forge?membrane=acme${q}`)).body.workstreams.map((w: { id: string }) => w.id)
      expect(await ids()).not.toContain(st.body.id)
      expect(await ids('&archived=1')).toContain(st.body.id)
      const listed = async (q = '') =>
        (await request(a).get(`/api/forge/streams?membrane=acme${q}`)).body.streams.map((w: { id: string }) => w.id)
      expect(await listed()).not.toContain(st.body.id)
      expect(await listed('&archived=1')).toContain(st.body.id)
      expect((await request(a).get('/api/forge/streams')).status).toBe(400)
      expect((await request(a).post(arch).send({ membrane: 'acme', status: 'active' })).body).toMatchObject({
        status: 'active'
      })
      expect(await ids()).toContain(st.body.id)
      expect((await port.get(st.body.id))!.state).toBe('in_progress')

      await port.addRelated('acme', {
        from: nid(WIDGET, 50),
        to: nid(WIDGET, 7),
        kind: 'related',
        reason: 'same sprocket',
        confidence: 0.8,
        source: 'rethink'
      })
      const enc = (s: string) => encodeURIComponent(s)
      const accept = await request(a).post(
        `/api/forge/edges/${enc(nid(WIDGET, 50))}/${enc(nid(WIDGET, 7))}/related/accept`
      )
      expect(accept.status).toBe(200)
      const after = await request(a).get('/api/forge?membrane=acme')
      expect(after.body.edges.find((e: { kind: string }) => e.kind === 'related')).toMatchObject({
        source: 'user',
        reason: 'same sprocket'
      })
      expect(
        (await request(a).delete(`/api/forge/edges/${enc(nid(WIDGET, 50))}/${enc(nid(WIDGET, 7))}/related`)).status
      ).toBe(200)
      expect(
        (await request(a).delete(`/api/forge/edges/${enc(nid(WIDGET, 50))}/${enc(nid(WIDGET, 7))}/related`)).status
      ).toBe(404)
      expect((await request(a).delete(`/api/forge/edges/a/b/bogus`)).status).toBe(400)
    })

    it('depends-on edges: POST creates one (user source), DELETE removes it with encoded ids', async () => {
      const a = app()
      await request(a).post('/api/forge/sync?membrane=acme')
      const st = await request(a).post('/api/forge/streams').send({ membrane: 'acme', name: 'Identity' })
      expect(st.body.id).toMatch(/^task:\/\//)
      const node = 'github:github.com/acme-labs/widget#7'
      const post = (body: object) => request(a).post('/api/forge/edges').send(body)
      const created = await post({ membrane: 'acme', from: node, to: st.body.id, kind: 'depends-on', reason: 'first' })
      expect(created.status).toBe(200)
      expect(created.body).toMatchObject({ from: node, to: st.body.id, kind: 'depends-on', source: 'user' })
      expect((await post({ membrane: 'acme', from: node, to: st.body.id, kind: 'related' })).status).toBe(400)
      expect((await post({ membrane: 'acme', from: node, to: st.body.id })).status).toBe(400)
      expect((await post({ from: node, to: st.body.id, kind: 'depends-on' })).status).toBe(400)
      expect((await post({ membrane: 'acme', from: node, to: node, kind: 'depends-on' })).status).toBe(400)
      const g = await request(a).get('/api/forge?membrane=acme')
      expect(g.body.edges).toContainEqual(expect.objectContaining({ from: node, to: st.body.id, kind: 'depends-on' }))

      const enc = encodeURIComponent
      const del = () => request(a).delete(`/api/forge/edges/${enc(node)}/${enc(st.body.id)}/depends-on?membrane=acme`)
      expect((await del()).status).toBe(200)
      expect((await del()).status).toBe(404)
      expect((await port.listRelated('acme')).some((e) => e.kind === 'depends-on')).toBe(false)
    })
  })
})
