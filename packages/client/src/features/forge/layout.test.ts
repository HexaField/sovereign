import { describe, it, expect } from 'vitest'
import type { WorkNode } from '@sovereign/core'
import {
  COL_W,
  NODE_H,
  NODE_W,
  OPEN_REGION,
  REGION_PAD,
  blockWidth,
  branchAliases,
  chainColumns,
  computeLayout,
  milestoneLayout,
  orderStreams,
  rectsOverlap,
  rowY,
  streamOfCard,
  streamTree,
  timeToX,
  treeCardId,
  type Layout,
  type MilestoneItem
} from './layout.js'
import { MILESTONES, NOW, at, change, edge, issue, iso, merged, plan, shuffled, stream, task } from './test-fixtures.js'

const CORE = 'demo-org/engine'
const APP = 'demo-org/app'

/** A made-up membrane: a 6-PR stack, a paired cross-repo pair, history, issues, a plan and task-only nodes. */
function sampleGraph() {
  const stack: WorkNode[] = []
  for (let i = 0; i < 6; i++) {
    stack.push(
      change(CORE, 100 + i, {
        title: `Stack part ${i + 1}`,
        workstreams: ['s-stack'],
        createdAt: iso(12 - i),
        updatedAt: iso(0.5 + i * 0.1),
        branch: { head: `stack/part-${i + 1}`, base: i === 0 ? 'dev' : `stack/part-${i}` }
      })
    )
  }
  const stackEdges = stack.slice(1).map((n, i) => edge(n, stack[i], 'base'))
  const coreOpen = change(CORE, 200, { createdAt: iso(4), updatedAt: iso(2) })
  const appOpen = change(APP, 59, { createdAt: iso(3), updatedAt: iso(0.2) })
  const history = [
    merged(CORE, 90, 1),
    merged(CORE, 91, 1.2),
    merged(CORE, 92, 6),
    merged(APP, 40, 9),
    change(CORE, 93, { state: 'closed', zone: 'past', closedAt: iso(15), createdAt: iso(30), updatedAt: iso(15) })
  ]
  const issues = [issue(CORE, 300, { createdAt: iso(40) }), issue(CORE, 301, { createdAt: iso(20) }), issue(APP, 7)]
  const t1 = task('decide-box', { workstreams: ['s-stack'], title: 'Decide the gate box' })
  const t2 = task('order-parts', { workstreams: ['s-stack'] })
  const nodes = [...stack, coreOpen, appOpen, ...history, ...issues, t1, t2]
  const edges = [
    ...stackEdges,
    edge(appOpen, coreOpen, 'paired'),
    edge(coreOpen, issues[1], 'closes', { dashed: true }),
    edge(issues[0], issues[1], 'references'),
    edge(t2, t1, 'depends-on')
  ]
  const workstreams = [stream('s-stack', 'Stack rollout')]
  return { nodes, edges, workstreams, stack, coreOpen, appOpen, history, issues, tasks: [t1, t2] }
}

function noOverlaps(layout: Layout): void {
  const rects: { x: number; y: number; w: number; h: number; id: string }[] = [...layout.nodes.values()]
  // A branch line is a 2-px strip in its row; it must not run under another node.
  for (const b of layout.branches) rects.push({ id: `line:${b.nodeId}`, x: b.x0, y: b.y - 1, w: b.x1 - b.x0, h: 2 })
  for (let i = 0; i < rects.length; i++)
    for (let j = i + 1; j < rects.length; j++)
      if (rectsOverlap(rects[i], rects[j])) throw new Error(`overlap: ${rects[i].id} × ${rects[j].id}`)
}

const item = (id: string, block = 'stream:s', rank = 2): MilestoneItem => ({ id, block, rank })

describe('milestoneLayout', () => {
  it('puts each item a column left of the longest chain of items that need it', () => {
    // c needs b, b needs a; d needs a directly.
    const items = ['a', 'b', 'c', 'd'].map((id) => item(id))
    const needs: Array<[string, string]> = [
      ['c', 'b'],
      ['b', 'a'],
      ['d', 'a']
    ]
    const l = milestoneLayout({ items, needs, blocks: ['stream:s'] })
    expect(Object.fromEntries([...l.at].map(([id, p]) => [id, p.col]))).toEqual({ a: 2, b: 1, c: 0, d: 0 })
    expect(l.at.get('a')!.x).toBeLessThan(l.at.get('b')!.x)
    expect(l.at.get('b')!.x).toBeLessThan(l.at.get('c')!.x)
    expect(l.at.get('a')!.x).toBe(REGION_PAD)
  })

  it('stacks one block per stream in tree order, each up to blockWidth cards wide, done work first', () => {
    const items = [
      item('y1', 'stream:y'),
      item('x1', 'stream:x', 4),
      item('x2', 'stream:x', 0),
      item('x3', 'stream:x', 2),
      item('loose', 'other')
    ]
    const l = milestoneLayout({ items, needs: [], blocks: ['stream:x', 'stream:y', 'other'] })
    const p = (id: string) => l.at.get(id)!
    expect(blockWidth(items.length)).toBe(2)
    // x: done x2, then x3 beside it, then x1 on the next row; y below x; other last.
    expect([p('x2').y, p('x3').y, p('x1').y]).toEqual([rowY(0), rowY(0), rowY(1)])
    expect(p('x3').x - p('x2').x).toBe(COL_W)
    expect(p('x1').x).toBe(p('x2').x)
    expect(p('y1').y).toBe(rowY(2))
    expect(p('loose').y).toBe(rowY(3))
    expect(l.right).toBe(p('x3').x + NODE_W)
  })

  it('grows blocks wider with the square root of the region size', () => {
    expect(blockWidth(10)).toBe(2)
    expect(blockWidth(108)).toBe(3)
    expect(blockWidth(600)).toBe(7)
  })

  it('puts a prerequisite in the free row nearest the mean row of what needs it', () => {
    const items = [item('a'), item('b'), item('c'), item('d'), item('e'), item('f'), item('need')]
    // Two-wide block: a b / c d / e f; `need` is needed by e and f (row 2).
    const l = milestoneLayout({
      items,
      needs: [
        ['e', 'need'],
        ['f', 'need']
      ],
      blocks: ['stream:s']
    })
    expect(l.at.get('need')!.y).toBe(l.at.get('e')!.y)
    expect(l.at.get('need')!.col).toBe(1)
  })

  it('starts a block on its given row and never overlaps, nor a fixed card', () => {
    const items = Array.from({ length: 30 }, (_, i) =>
      item(`n${String(i).padStart(2, '0')}`, i % 3 ? 'stream:a' : 'stream:b')
    )
    const needs: Array<[string, string]> = items.slice(10).map((it, i) => [items[i].id, it.id])
    const fixed = [{ x: REGION_PAD + COL_W, y: rowY(0), w: NODE_W, h: NODE_H }]
    const l = milestoneLayout({
      items,
      needs,
      blocks: ['stream:a', 'stream:b'],
      blockRow: new Map([['stream:b', 20]]),
      fixed
    })
    const rects = [...l.at.entries()].map(([id, p]) => ({ id, x: p.x, y: p.y, w: NODE_W, h: NODE_H }))
    for (let i = 0; i < rects.length; i++) {
      expect(rectsOverlap(rects[i], fixed[0])).toBe(false)
      for (let j = i + 1; j < rects.length; j++) expect(rectsOverlap(rects[i], rects[j])).toBe(false)
    }
    const bRows = items.filter((it) => it.block === 'stream:b' && l.at.get(it.id)!.col === 0)
    for (const it of bRows) expect(l.at.get(it.id)!.y).toBeGreaterThanOrEqual(rowY(20))
  })

  it('counts a cycle once', () => {
    const col = chainColumns(
      ['a', 'b'],
      [
        ['a', 'b'],
        ['b', 'a']
      ]
    )
    expect(col.size).toBe(2)
    expect(Math.max(...col.values())).toBe(1)
  })
})

describe('computeLayout', () => {
  it('without milestones: past < now (0) < one "Open work" region holding all open work', () => {
    const g = sampleGraph()
    const l = computeLayout({ ...g, now: NOW })
    expect(l.regions).toEqual([expect.objectContaining({ id: OPEN_REGION, name: 'Open work' })])
    const [r] = l.regions
    expect(r.x0).toBeGreaterThan(0)
    for (const n of g.history) expect(l.nodes.get(n.id)!.x + NODE_W).toBeLessThan(0)
    for (const n of [...g.stack, g.coreOpen, g.appOpen, ...g.issues, ...g.tasks]) {
      const p = l.nodes.get(n.id)!
      expect(p.region).toBe(OPEN_REGION)
      expect(p.x).toBeGreaterThanOrEqual(r.x0)
      expect(p.x + p.w).toBeLessThanOrEqual(r.x1)
    }
    expect(r).toMatchObject({ open: 13, done: 5 })
  })

  it('puts open work in the region of its milestone, regions in milestone order; none or unknown goes last', () => {
    const a = issue(CORE, 1, at('alpha'))
    const b = issue(CORE, 2, at('beta'))
    const c = issue(CORE, 3, at('launch'))
    const loose = issue(CORE, 4)
    const gone = issue(CORE, 5, at('retired'))
    const done = merged(CORE, 6, 2, at('alpha'))
    const l = computeLayout({
      nodes: [a, b, c, loose, gone, done],
      edges: [],
      workstreams: [],
      now: NOW,
      milestones: MILESTONES
    })
    expect(l.regions.map((r) => r.id)).toEqual(['alpha', 'beta', 'launch'])
    expect(l.regions[0].note).toBe('First users')
    expect(l.regions[0].x1).toBeLessThan(l.regions[1].x0)
    expect(l.regions[1].x1).toBeLessThan(l.regions[2].x0)
    const region = (n: WorkNode) => l.nodes.get(n.id)!.region
    expect([a, b, c, loose, gone].map(region)).toEqual(['alpha', 'beta', 'launch', 'launch', 'launch'])
    expect(l.regions.map((r) => [r.open, r.done])).toEqual([
      [1, 1],
      [1, 0],
      [3, 0]
    ])
    noOverlaps(l)
  })

  it('places past items by close date, newest nearest the divider', () => {
    const g = sampleGraph()
    const l = computeLayout({ ...g, now: NOW })
    const x = (n: WorkNode) => l.nodes.get(n.id)!.x
    const [m90, m91, m92, , closed93] = g.history
    expect(x(m90)).toBeGreaterThan(x(m91))
    expect(x(m91)).toBeGreaterThan(x(m92))
    expect(x(m92)).toBeGreaterThan(x(closed93))
    expect(x(m92) + NODE_W).toBeCloseTo(timeToX(Date.parse(m92.closedAt!), NOW))
  })

  it('chains a stack left → right along its base edges: each part right of its base', () => {
    const g = sampleGraph()
    const l = computeLayout({ ...g, now: NOW })
    const placed = g.stack.map((n) => l.nodes.get(n.id)!)
    for (let i = 1; i < placed.length; i++) expect(placed[i].x - placed[i - 1].x).toBe(COL_W)
    expect(new Set(placed.map((p) => p.row)).size).toBe(1)
    // Only past items draw branch lines.
    expect(l.branches.filter((b) => g.stack.some((n) => n.id === b.nodeId))).toEqual([])
  })

  it('an item of a stream the canvas does not draw belongs to its repo, with no link to a card', () => {
    const goal = stream('g', 'Goal')
    const a = issue(CORE, 1, { workstreams: ['d'] })
    const b = issue(CORE, 2, { workstreams: ['g'] })
    const l = computeLayout({ nodes: [a, b], edges: [], workstreams: [goal], now: NOW })
    expect(l.nodes.get(a.id)!.group).toBe(`repo:${CORE}`)
    expect(l.nodes.get(b.id)!.group).toBe('stream:g')
    expect(l.tree.members).toEqual([{ from: b.id, to: treeCardId(OPEN_REGION, 'g') }])
  })

  it('links a related node to the epic only with Owned + related, marked related; the owner wins', () => {
    const g = sampleGraph()
    const other = stream('z-other', 'Z other', { status: 'active' })
    const rel = { ...g.coreOpen, relatedStreams: ['s-stack'] }
    const ownedRel = { ...g.issues[0], workstreams: ['z-other'], relatedStreams: ['s-stack'] }
    const nodes = g.nodes.map((n) => (n.id === rel.id ? rel : n.id === ownedRel.id ? ownedRel : n))
    const input = { ...g, nodes, workstreams: [...g.workstreams, other], now: NOW }

    const owned = computeLayout(input)
    expect(owned.nodes.get(rel.id)).toMatchObject({ group: `repo:${CORE}` })
    expect(owned.nodes.get(rel.id)).not.toHaveProperty('related')
    expect(owned.tree.members.some((m) => m.from === rel.id)).toBe(false)

    const withRelated = computeLayout({ ...input, related: true })
    expect(withRelated.nodes.get(rel.id)).toMatchObject({ group: 'stream:s-stack', related: true })
    expect(withRelated.tree.members).toContainEqual({
      from: rel.id,
      to: treeCardId(OPEN_REGION, 's-stack'),
      related: true
    })
    expect(withRelated.nodes.get(ownedRel.id)).toMatchObject({ group: 'stream:z-other' })
    expect(withRelated.nodes.get(ownedRel.id)).not.toHaveProperty('related')
  })

  it('links an item to its stream card unless an item of its own stream needs it', () => {
    const g = sampleGraph()
    const l = computeLayout({ ...g, now: NOW })
    const card = treeCardId(OPEN_REGION, 's-stack')
    // The stack's last part and t2 carry the links; the parts and t1 below them are needed by their stream.
    expect(l.tree.members.map((m) => m.from).sort()).toEqual([g.stack[5].id, g.tasks[1].id].sort())
    for (const m of l.tree.members) expect(m.to).toBe(card)
    for (const n of [...g.stack, ...g.tasks]) expect(l.nodes.get(n.id)!.card).toBe(card)
  })

  it('never overlaps two nodes, or a node and a branch line', () => {
    const g = sampleGraph()
    noOverlaps(computeLayout({ ...g, now: NOW }))
    const dense: WorkNode[] = []
    for (let i = 0; i < 60; i++) dense.push(merged(CORE, 1000 + i, 2 + (i % 3) * 0.01))
    for (let i = 0; i < 40; i++) dense.push(change(CORE, 2000 + i, { createdAt: iso(3 + i), updatedAt: iso(i % 5) }))
    for (let i = 0; i < 30; i++) dense.push(issue(CORE, 3000 + i, { createdAt: iso(i) }))
    const edges = dense.slice(60, 100).map((n, i) => edge(n, dense[100 + (i % 30)], 'depends-on'))
    const l = computeLayout({ nodes: dense, edges, workstreams: [], now: NOW, since: NOW - 21 * 86_400_000 })
    noOverlaps(l)
    expect(l.nodes.size).toBe(dense.length)
  })

  it('is deterministic: a shuffled input gives the identical layout', () => {
    const g = sampleGraph()
    const a = computeLayout({ ...g, now: NOW })
    const b = computeLayout({
      nodes: shuffled(g.nodes, 3),
      edges: shuffled(g.edges, 11),
      workstreams: g.workstreams,
      now: NOW
    })
    expect([...b.nodes.entries()].sort()).toEqual([...a.nodes.entries()].sort())
    expect(b.tree).toEqual(a.tree)
    expect(b.branches).toEqual(a.branches)
    expect(b.edges).toEqual(a.edges)
  })

  it('clips branch lines that fork before the loaded window', () => {
    const old = merged(CORE, 5, 1, { createdAt: iso(90) })
    const since = NOW - 21 * 86_400_000
    const l = computeLayout({ nodes: [old], edges: [], workstreams: [], now: NOW, since })
    expect(l.branches).toEqual([expect.objectContaining({ nodeId: old.id, clipped: true, x0: timeToX(since, NOW) })])
  })

  it('draws a live branch as its change, and redirects edges to it', () => {
    const c = change(CORE, 8, { branch: { head: 'feat/x', base: 'dev' } })
    const br: WorkNode = {
      ...change(CORE, 0),
      id: 'github:github.com/demo-org/engine@feat/x',
      kind: 'branch',
      number: undefined,
      title: 'feat/x',
      branch: { head: 'feat/x', base: 'dev' }
    }
    const i = issue(CORE, 9)
    const l = computeLayout({ nodes: [c, br, i], edges: [edge(br, i, 'references')], workstreams: [], now: NOW })
    expect(l.nodes.has(br.id)).toBe(false)
    expect(l.alias.get(br.id)).toBe(c.id)
    expect(l.edges).toEqual([expect.objectContaining({ from: c.id, to: i.id, kind: 'references' })])
  })

  it('drops edges whose ends are not loaded, and duplicate edges', () => {
    const a = change(CORE, 1)
    const b = issue(CORE, 2)
    const l = computeLayout({
      nodes: [a, b],
      edges: [edge(a, b, 'closes'), edge(a, b, 'closes'), edge(a, 'github:github.com/x/y#1', 'references')],
      workstreams: [],
      now: NOW
    })
    expect(l.edges).toHaveLength(1)
  })
})

describe('stored positions', () => {
  const nodes = () => [issue(CORE, 1, at('alpha')), issue(CORE, 2, at('alpha')), issue(CORE, 3, at('beta'))]

  it('puts a stored card where the user left it, region-local, and auto cards keep clear of it', () => {
    const [a, b, c] = nodes()
    const auto = computeLayout({ nodes: [a, b, c], edges: [], workstreams: [], now: NOW, milestones: MILESTONES })
    const bAuto = auto.nodes.get(b.id)!
    // Drop a onto b's auto place.
    const positions = [{ id: a.id, region: 'alpha', x: bAuto.x - auto.regions[0].x0, y: bAuto.y }]
    const l = computeLayout({
      nodes: [a, b, c],
      edges: [],
      workstreams: [],
      now: NOW,
      milestones: MILESTONES,
      positions
    })
    expect(l.nodes.get(a.id)).toMatchObject({ x: bAuto.x, y: bAuto.y, stored: true })
    expect(l.nodes.get(a.id)).not.toHaveProperty('outside')
    expect(rectsOverlap(l.nodes.get(a.id)!, l.nodes.get(b.id)!)).toBe(false)
    noOverlaps(l)
  })

  it('marks a card stored in another region than its milestone as outside; drops a stale region', () => {
    const [a, b, c] = nodes()
    const positions = [
      { id: a.id, region: 'launch', x: 0, y: 0 },
      { id: c.id, region: 'retired', x: 0, y: 0 }
    ]
    const l = computeLayout({
      nodes: [a, b, c],
      edges: [],
      workstreams: [],
      now: NOW,
      milestones: MILESTONES,
      positions
    })
    expect(l.nodes.get(a.id)).toMatchObject({ region: 'launch', x: l.regions[2].x0, outside: true })
    expect(l.nodes.get(c.id)).toMatchObject({ region: 'beta' })
    expect(l.nodes.get(c.id)).not.toHaveProperty('stored')
  })

  it('widens a region to hold a card stored past its right edge', () => {
    const [a] = nodes()
    const positions = [{ id: a.id, region: 'alpha', x: 3000, y: 0 }]
    const l = computeLayout({ nodes: [a], edges: [], workstreams: [], now: NOW, milestones: MILESTONES, positions })
    expect(l.regions[0].x1).toBeGreaterThanOrEqual(l.regions[0].x0 + 3000 + NODE_W)
  })

  it('keeps a stored tree card in its region', () => {
    const s = stream('s', 'S')
    const a = issue(CORE, 1, { ...at('beta'), workstreams: ['s'] })
    const id = treeCardId('beta', 's')
    const l = computeLayout({
      nodes: [a],
      edges: [],
      workstreams: [s],
      now: NOW,
      milestones: MILESTONES,
      positions: [{ id, region: 'beta', x: 500, y: 300 }]
    })
    expect(l.nodes.get(id)).toMatchObject({ x: l.regions[1].x0 + 500, y: 300, stored: true })
  })
})

/**
 * A goal tree: goal G → A (a plan's stream, plan node loaded) and B; A → C; plus an empty goal E.
 * A's and C's work is in alpha; B's in beta.
 */
function treeGraph() {
  const planA = plan('plans/auth.md', { workstreams: ['g'] })
  const g = stream('g', 'Closed beta', { status: 'active' })
  const a = stream('a', 'Auth', { parentId: 'g', plan: planA.id, status: 'active' })
  const b = stream('b', 'Delivery', { parentId: 'g' })
  const c = stream('c', 'Revocation', { parentId: 'a' })
  const e = stream('e', 'Someday', { milestone: 'beta' })
  const inA = issue(CORE, 10, { workstreams: ['a'], ...at('alpha') })
  const inB = change(CORE, 11, { workstreams: ['b'], ...at('beta') })
  const inC = issue(CORE, 12, { workstreams: ['c'], ...at('alpha') })
  const inC2 = task('logout', { workstreams: ['c'], ...at('alpha') })
  const doneC = merged(CORE, 13, 2, { workstreams: ['c'], ...at('alpha') })
  const nodes = [planA, inA, inB, inC, inC2, doneC]
  const edges = [edge(planA, inA, 'plans'), edge(inC2, inC, 'depends-on')]
  return { nodes, edges, workstreams: [e, b, g, c, a], milestones: MILESTONES, planA, inA, inB, inC, inC2, doneC }
}

describe('goal tree per region', () => {
  it('gives each region the cards of the streams that hold its work, and their ancestors', () => {
    const t = treeGraph()
    const l = computeLayout({ ...t, now: NOW })
    const ids = [...l.tree.cards.keys()].sort()
    expect(ids).toEqual(
      [
        treeCardId('alpha', 'g'),
        treeCardId('alpha', 'a'),
        treeCardId('alpha', 'c'),
        treeCardId('beta', 'g'),
        treeCardId('beta', 'b'),
        treeCardId('beta', 'e')
      ].sort()
    )
    expect(streamOfCard(treeCardId('alpha', 'c'))).toBe('c')
    expect(streamOfCard(t.inA.id)).toBeNull()
    // The plan of a drawn stream is its document, not an item.
    expect(l.nodes.has(t.planA.id)).toBe(false)
  })

  it('stands the tree right of its region’s items, roots furthest right, linked child → parent', () => {
    const t = treeGraph()
    const l = computeLayout({ ...t, now: NOW })
    const p = (s: string) => l.nodes.get(treeCardId('alpha', s))!
    expect(p('g').x - p('a').x).toBe(COL_W)
    expect(p('a').x - p('c').x).toBe(COL_W)
    for (const n of [t.inA, t.inC, t.inC2]) expect(l.nodes.get(n.id)!.x + NODE_W).toBeLessThan(p('c').x)
    expect(p('g').x + p('g').w).toBeLessThanOrEqual(l.regions[0].x1)
    expect(l.tree.links).toContainEqual({ from: treeCardId('alpha', 'c'), to: treeCardId('alpha', 'a') })
    expect(l.tree.links).toContainEqual({ from: treeCardId('beta', 'b'), to: treeCardId('beta', 'g') })
  })

  it('sits a card at the mean row of its items and child cards', () => {
    const t = treeGraph()
    const l = computeLayout({ ...t, now: NOW })
    const y = (id: string) => l.nodes.get(id)!.y
    expect(y(treeCardId('alpha', 'c'))).toBe(y(t.inC2.id)) // only inC2 sits in column 0
    expect(y(treeCardId('alpha', 'a'))).toBe((y(t.inA.id) + y(treeCardId('alpha', 'c'))) / 2)
  })

  it('counts each card’s progress over its region only, done work included', () => {
    const t = treeGraph()
    const l = computeLayout({ ...t, now: NOW })
    expect(l.tree.progress.get(treeCardId('alpha', 'c'))).toEqual({ done: 1, total: 3, blocked: 1 })
    expect(l.tree.progress.get(treeCardId('alpha', 'g'))).toEqual({ done: 1, total: 4, blocked: 1 })
    expect(l.tree.progress.get(treeCardId('beta', 'g'))).toEqual({ done: 0, total: 1, blocked: 0 })
  })

  it('a depends-on edge with a stream or plan end joins the stream’s card in the other end’s region', () => {
    const t = treeGraph()
    const edges = [...t.edges, edge(t.inB, 'a', 'depends-on'), edge(t.inC, t.planA, 'references')]
    const l = computeLayout({ ...t, edges, now: NOW })
    expect(l.edges).toContainEqual(expect.objectContaining({ from: t.inB.id, to: treeCardId('alpha', 'a') }))
    expect(l.edges).toContainEqual(expect.objectContaining({ from: t.inC.id, to: treeCardId('alpha', 'a') }))
  })

  it('lines up a goal’s blocks on one row across regions', () => {
    const g1 = stream('g1', 'One')
    const g2 = stream('g2', 'Two')
    const nodes = [
      ...Array.from({ length: 6 }, (_, i) => issue(CORE, 1 + i, { workstreams: ['g1'], ...at('alpha') })),
      issue(CORE, 20, { workstreams: ['g2'], ...at('alpha') }),
      issue(CORE, 21, { workstreams: ['g2'], ...at('beta') })
    ]
    const l = computeLayout({ nodes, edges: [], workstreams: [g1, g2], now: NOW, milestones: MILESTONES })
    expect(l.nodes.get(nodes[7].id)!.y).toBe(l.nodes.get(nodes[6].id)!.y)
    expect(l.nodes.get(nodes[7].id)!.y).toBe(rowY(3))
  })

  it('draws no tree without streams', () => {
    const l = computeLayout({ nodes: [issue(CORE, 1)], edges: [], workstreams: [], now: NOW })
    expect(l.tree.cards.size).toBe(0)
    expect(l.tree.links).toEqual([])
  })
})

describe('helpers', () => {
  it('streamTree gives depths and cuts a parent cycle', () => {
    const t = streamTree([
      stream('b', 'B', { parentId: 'a' }),
      stream('a', 'A'),
      stream('x', 'X', { parentId: 'y' }),
      stream('y', 'Y', { parentId: 'x' })
    ])
    expect(t.order.map((s) => s.id)).toEqual(['a', 'b', 'x', 'y'])
    expect(Object.fromEntries(t.depth)).toEqual({ a: 0, b: 1, x: 0, y: 1 })
    expect(t.parent.get('b')).toBe('a')
    expect(t.parent.has('x')).toBe(false)
    expect(t.children.get('a')).toEqual(['b'])
  })

  it('orderStreams puts children after their parent and survives a parent cycle', () => {
    const s = orderStreams([
      stream('b', 'B', { parentId: 'a' }),
      stream('c', 'C'),
      stream('a', 'A'),
      stream('x', 'X', { parentId: 'y' }),
      stream('y', 'Y', { parentId: 'x' })
    ])
    expect(s.map((x) => x.id)).toEqual(['c', 'a', 'b', 'x', 'y'])
  })

  it('branchAliases prefers the open change for a reused branch name', () => {
    const old = merged(CORE, 1, 5, { branch: { head: 'feat/y', base: 'dev' } })
    const open = change(CORE, 2, { branch: { head: 'feat/y', base: 'dev' } })
    const br: WorkNode = {
      ...change(CORE, 0),
      id: 'b',
      kind: 'branch',
      title: 'feat/y',
      branch: { head: 'feat/y', base: 'dev' }
    }
    expect(branchAliases([old, br, open]).get('b')).toBe(open.id)
  })
})
