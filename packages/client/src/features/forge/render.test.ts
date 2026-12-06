import { describe, it, expect } from 'vitest'
import type { WorkNode } from '@sovereign/core'
import { computeLayout, OPEN_REGION, treeCardId, type Layout } from './layout.js'
import { detailFor } from './lod.js'
import { COMPACT_TEXT_PX, drawFrame, nodeLabel, wrapText, type FrameInput } from './render.js'
import { computeRuler } from './ruler.js'
import { buildScene, hitAt, type Scene } from './scene.js'
import {
  CONFLICT_EDGE,
  DEFAULT_PALETTE,
  DIMMED,
  NEEDED_SOONER,
  OUTSIDE_CARD,
  REGION_TINTS,
  STATE_COLORS,
  edgeStyle
} from './style.js'
import { progressLabel } from './tree-model.js'
import { MILESTONES, NOW, at, change, edge, issue, merged, plan, stream, task } from './test-fixtures.js'

/** A 2D context that records calls instead of painting. */
function recordingContext() {
  const calls: { name: string; args: unknown[] }[] = []
  const state: Record<string, unknown> = { font: '10px sans-serif', canvas: { width: 1200, height: 600 } }
  const ctx = new Proxy(state, {
    get(target, prop: string) {
      if (prop in target) return target[prop]
      if (prop === 'measureText') return (s: string) => ({ width: s.length * 6 })
      return (...args: unknown[]) => {
        calls.push({ name: prop, args })
      }
    },
    set(target, prop: string, value) {
      target[prop] = value
      calls.push({ name: `set:${prop}`, args: [value] })
      return true
    }
  }) as unknown as CanvasRenderingContext2D
  const texts = () => calls.filter((c) => c.name === 'fillText').map((c) => String(c.args[0]))
  const sets = (prop: string) => calls.filter((c) => c.name === `set:${prop}`).map((c) => c.args[0])
  return { ctx, calls, texts, sets }
}

const R = 'demo-org/engine'

const sceneOf = (layout: Layout, nodes: WorkNode[], dimmed: string[] = [], scale = 1): Scene => {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  return buildScene(layout, byId, new Set(byId.keys()), new Set(dimmed), scale)
}

/** Draw a scene with the view centred on `id` (or at a given viewport). */
function draw(scene: Scene, at: string | FrameInput['vp'], extra: Partial<FrameInput> = {}) {
  const p = typeof at === 'string' ? scene.layout.nodes.get(at)! : null
  const vp = p ? { tx: 600 - p.x, ty: 300 - p.y, scale: 1 } : (at as FrameInput['vp'])
  const rec = recordingContext()
  const stats = drawFrame(rec.ctx, {
    scene,
    vp,
    width: 1200,
    height: 600,
    dpr: 1,
    palette: DEFAULT_PALETTE,
    overlays: new Map(),
    selectedId: null,
    hoverId: null,
    time: 0,
    ...extra
  })
  return { ...rec, stats }
}

// At scale 0.5 with tx 400 the 1200-px view spans world x −800…1600: the past and the first region.
function frame(nodes: WorkNode[], vp = { tx: 400, ty: 20, scale: 0.5 }, dpr = 2) {
  const edges = [edge(nodes[1], nodes[0], 'base'), edge(nodes[1], nodes[2], 'references')]
  const layout = computeLayout({ nodes, edges, workstreams: [], now: NOW })
  const scene = sceneOf(layout, nodes, [], vp.scale)
  const overlays = new Map([
    [nodes[1].id, { nodeId: nodes[1].id, subagents: [{ key: 'k', label: 's', startedAt: 0 }] }]
  ])
  return { ...draw(scene, vp, { dpr, overlays }), layout }
}

describe('drawFrame', () => {
  const nodes = [
    merged(R, 1, 1),
    change(R, 2, { createdAt: new Date(NOW - 0.5 * 86_400_000).toISOString() }),
    issue(R, 3)
  ]

  it('scales by devicePixelRatio and draws what is on screen', () => {
    const { calls, stats } = frame(nodes)
    const first = calls.find((c) => c.name === 'setTransform')!
    expect(first.args).toEqual([2, 0, 0, 2, 0, 0])
    expect(stats.nodesDrawn).toBe(3)
    expect(stats.edgesDrawn).toBe(2)
  })

  it('keeps edges one screen width at any zoom, and drops references when zoomed out to dots', () => {
    const { sets, stats } = frame(nodes, { tx: 400, ty: 20, scale: 0.2 })
    expect(stats.edgesDrawn).toBe(1)
    const base = edgeStyle(edge(nodes[1], nodes[0], 'base'), nodes[0])
    expect(sets('lineWidth')).toContain(base.width / 0.2)
  })

  it('culls nodes and edges outside the viewport', () => {
    // Pan far right, past every node.
    const { stats } = frame(nodes, { tx: -100_000, ty: 20, scale: 1 })
    expect(stats.nodesDrawn).toBe(0)
    expect(stats.edgesDrawn).toBe(0)
  })

  it('dashes reference edges and keeps base edges solid', () => {
    const { calls } = frame(nodes)
    const dashes = calls.filter((c) => c.name === 'setLineDash').map((c) => (c.args[0] as number[]).length)
    expect(dashes).toContain(0)
    expect(dashes).toContain(2)
  })

  it('keeps animating while a visible ring pulses', () => {
    expect(frame(nodes).stats.animating).toBe(true)
    expect(frame(nodes, { tx: -100_000, ty: 20, scale: 1 }).stats.animating).toBe(false)
  })

  it('draws bands, not past nodes, when zoomed out', () => {
    const { stats } = frame(nodes, { tx: 200, ty: 20, scale: 0.1 })
    expect(stats.bandsDrawn).toBe(1)
    expect(stats.nodesDrawn).toBe(2)
  })

  it('labels now and the past, and no future zone', () => {
    const { texts } = frame(nodes)
    expect(texts()).toContain('NOW')
    expect(texts()).toContain('← PAST')
    expect(texts()).not.toContain('FUTURE →')
  })
})

describe('regions', () => {
  it('with no milestones, draws one tinted "Open work" region with its open and done counts', () => {
    const nodes = [merged(R, 1, 1), issue(R, 2), issue(R, 3)]
    const layout = computeLayout({ nodes, edges: [], workstreams: [], now: NOW })
    expect(layout.regions.map((r) => r.id)).toEqual([OPEN_REGION])
    const { texts, sets, stats } = draw(sceneOf(layout, nodes), { tx: 400, ty: 20, scale: 0.5 })
    expect(texts()).toContain('Open work')
    // The merged one sits in the past but counts as done work of its (here the only) region.
    expect(texts()).toContain('2 open · 1 done')
    expect(sets('fillStyle')).toContain(REGION_TINTS[0])
    expect(stats.nodesDrawn).toBe(3)
  })

  it('draws a band and a header per milestone, in order, with the note and the counts', () => {
    const nodes = [
      issue(R, 1, at('alpha')),
      issue(R, 2, at('alpha')),
      issue(R, 3, at('beta')),
      issue(R, 4, { ...at('launch'), state: 'planned' }),
      issue(R, 5)
    ]
    const layout = computeLayout({ nodes, edges: [], workstreams: [], now: NOW, milestones: MILESTONES })
    expect(layout.regions.map((r) => r.name)).toEqual(['Alpha', 'Beta', 'Launch'])
    // Fit the three regions on screen.
    const scale = 1200 / (layout.bounds.maxX + 200)
    const { texts, sets } = draw(sceneOf(layout, nodes, [], scale), { tx: 100, ty: 50, scale })
    const t = texts()
    expect(t.indexOf('Alpha')).toBeLessThan(t.indexOf('Beta'))
    expect(t.indexOf('Beta')).toBeLessThan(t.indexOf('Launch'))
    expect(t).toContain('First users')
    // Alpha two, Beta one, Launch two: the planned one and the one with no milestone (the last region).
    expect(t.filter((x) => x === '2 open · 0 done')).toHaveLength(2)
    expect(t).toContain('1 open · 0 done')
    expect(sets('fillStyle')).toEqual(expect.arrayContaining(REGION_TINTS))
  })

  it('adds the open cards in focus to each header while a focus dims cards', () => {
    const nodes = [issue(R, 1, at('alpha')), issue(R, 2, at('alpha')), issue(R, 3, at('beta'))]
    const layout = computeLayout({ nodes, edges: [], workstreams: [], now: NOW, milestones: MILESTONES })
    const scene = sceneOf(layout, nodes, [nodes[1].id])
    const { texts } = draw(scene, { tx: 0, ty: 50, scale: 0.4 }, { marks: computeRuler(scene) })
    expect(texts()).toContain('2 open · 0 done · 1 in focus')
    expect(texts()).toContain('1 open · 0 done · 1 in focus')
  })
})

describe('cards', () => {
  it('draws a planned item with a light grey stripe and its title in muted italics', () => {
    const n = issue(R, 1, { state: 'planned', title: 'Later' })
    const layout = computeLayout({ nodes: [n], edges: [], workstreams: [], now: NOW })
    const { sets } = draw(sceneOf(layout, [n]), n.id)
    expect(STATE_COLORS.planned).toBe('#d1d5db')
    expect(sets('fillStyle')).toContain('#d1d5db')
    expect(sets('font').some((f) => String(f).startsWith('italic'))).toBe(true)
  })

  it('shows the label instead of the title when one is set', () => {
    const n = issue(R, 1, { title: 'A long title', label: 'Short' })
    const layout = computeLayout({ nodes: [n], edges: [], workstreams: [], now: NOW })
    expect(draw(sceneOf(layout, [n]), n.id).texts()).toContain('#1 Short')
  })

  it('zoomed out (compact), names an item card by its label, else its title, never by its number alone', () => {
    const labelled = issue(R, 14, { title: 'Search by product name', label: 'Search' })
    const titled = issue(R, 15, { title: 'Email a receipt' })
    const nodes = [labelled, titled]
    const layout = computeLayout({ nodes, edges: [], workstreams: [], now: NOW })
    const p = layout.nodes.get(labelled.id)!
    const scale = 0.5
    expect(detailFor(scale)).toBe('compact')
    const { texts, sets } = draw(sceneOf(layout, nodes, [], scale), {
      tx: 300 - p.x * scale,
      ty: 200 - p.y * scale,
      scale
    })
    expect(texts()).toContain('Search')
    expect(texts()).toContain('Email a receipt')
    expect(texts()).not.toContain('#14')
    expect(sets('font').some((f) => String(f).includes(`${COMPACT_TEXT_PX}px`))).toBe(true)
  })

  it('names an item by its number only when it has no title', () => {
    expect(nodeLabel({ number: 7, title: '' }, 'compact')).toBe('#7')
    expect(nodeLabel({ number: 7, title: '' }, 'full')).toBe('#7')
    expect(nodeLabel({ number: 7, title: 'Fix', label: 'Short' }, 'full')).toBe('#7 Short')
    expect(nodeLabel({ title: 'Plan' }, 'compact')).toBe('Plan')
  })

  it('wraps a name onto at most two lines, the last cut with …', () => {
    const ctx = {
      measureText: (s: string) => ({ width: s.length * 10 }),
      font: '10px x'
    } as unknown as CanvasRenderingContext2D
    expect(wrapText(ctx, 'Checkout that holds stock', 130, 2)).toEqual(['Checkout that', 'holds stock'])
    expect(wrapText(ctx, 'Checkout that holds stock', 120, 2)).toEqual(['Checkout', 'that holds …'])
    expect(wrapText(ctx, 'Short', 120, 2)).toEqual(['Short'])
    const cut = wrapText(ctx, 'one two three four five six seven', 90, 2)
    expect(cut).toHaveLength(2)
    expect(cut[1].endsWith('…')).toBe(true)
    expect(wrapText(ctx, '', 90, 2)).toEqual([])
  })

  it('draws a faded card grey, with no ring, and blurs it through the dim layer when given', () => {
    const n = change(R, 1, { ci: 'failing' })
    const layout = computeLayout({ nodes: [n], edges: [], workstreams: [], now: NOW })
    const scene = sceneOf(layout, [n], [n.id])
    const plain = draw(scene, n.id)
    expect(plain.sets('fillStyle')).toContain(DIMMED.color)
    expect(plain.sets('fillStyle')).not.toContain(STATE_COLORS.open)
    expect(plain.sets('globalAlpha')).toContain(DIMMED.alpha)
    expect(plain.calls.some((c) => c.name === 'drawImage')).toBe(false)
    const layer = recordingContext()
    const blurred = draw(scene, n.id, { dimLayer: layer.ctx })
    expect(layer.sets('fillStyle')).toContain(DIMMED.color)
    expect(blurred.sets('filter')).toEqual([`blur(${DIMMED.blur}px)`])
    expect(blurred.calls.some((c) => c.name === 'drawImage')).toBe(true)
  })

  it('a faded card takes no clicks', () => {
    const n = issue(R, 1)
    const layout = computeLayout({ nodes: [n], edges: [], workstreams: [], now: NOW })
    const p = layout.nodes.get(n.id)!
    expect(hitAt(sceneOf(layout, [n]), p.x + 5, p.y + 5)).toBe(n.id)
    expect(hitAt(sceneOf(layout, [n], [n.id]), p.x + 5, p.y + 5)).toBeNull()
  })

  it('draws the priority on the second line, the needed-sooner corner and the outside-its-milestone border', () => {
    const a = issue(R, 1, at('beta', { neededSooner: 'alpha' }))
    const b = issue(R, 2, at('beta'))
    const layout = computeLayout({
      nodes: [a, b],
      edges: [],
      workstreams: [],
      now: NOW,
      milestones: MILESTONES,
      positions: [{ id: b.id, region: 'alpha', x: 300, y: 0 }]
    })
    expect(layout.nodes.get(b.id)!.outside).toBe(true)
    const scene = sceneOf(layout, [a, b])
    const ruler = computeRuler(scene)
    const { texts, sets } = draw(scene, a.id, { marks: ruler, skip: new Set([b.id]) })
    expect(texts()).toContain(String(ruler.priority.get(a.id)))
    expect(sets('fillStyle')).toContain(NEEDED_SOONER)
    expect(sets('strokeStyle')).not.toContain(OUTSIDE_CARD.color)
    const outside = draw(scene, b.id, { marks: ruler, skip: new Set([a.id]) })
    expect(outside.sets('strokeStyle')).toContain(OUTSIDE_CARD.color)
  })

  it('draws a prerequisite placed right of its needer as a red conflict edge', () => {
    const needer = issue(R, 1)
    const prereq = issue(R, 2)
    const edges = [edge(needer, prereq, 'depends-on')]
    const placed = (x: number) =>
      computeLayout({
        nodes: [needer, prereq],
        edges,
        workstreams: [],
        now: NOW,
        positions: [
          { id: needer.id, region: OPEN_REGION, x: 0, y: 0 },
          { id: prereq.id, region: OPEN_REGION, x, y: 120 }
        ]
      })
    const conflict = draw(sceneOf(placed(600), [needer, prereq]), needer.id)
    expect(conflict.sets('strokeStyle')).toContain(CONFLICT_EDGE.color)
    const fine = draw(sceneOf(placed(0), [needer, prereq]), needer.id)
    expect(fine.sets('strokeStyle')).not.toContain(CONFLICT_EDGE.color)
  })

  it('draws a drag in two layers: the base without the moving cards, then only them and their lines', () => {
    const a = issue(R, 1)
    const b = issue(R, 2)
    const c = issue(R, 3)
    const nodes = [a, b, c]
    const layout = computeLayout({ nodes, edges: [edge(a, b, 'depends-on')], workstreams: [], now: NOW })
    const scene = sceneOf(layout, nodes)
    const all = draw(scene, a.id)
    const base = draw(scene, a.id, { skip: new Set([a.id]) })
    const top = draw(scene, a.id, { only: new Set([a.id]) })
    expect(all.stats.nodesDrawn).toBe(3)
    expect(base.stats.nodesDrawn).toBe(2)
    expect(base.stats.edgesDrawn).toBe(0)
    expect(top.stats.nodesDrawn).toBe(1)
    expect(top.stats.edgesDrawn).toBe(1)
    // The top layer paints over the base: no clear, no region headers.
    expect(top.calls.some((c) => c.name === 'fillRect')).toBe(false)
  })

  it('outlines every shift-picked card and draws the selection box', () => {
    const a = issue(R, 1)
    const layout = computeLayout({ nodes: [a], edges: [], workstreams: [], now: NOW })
    const { sets, calls } = draw(sceneOf(layout, [a]), a.id, {
      selection: new Set([a.id]),
      box: { x: 10, y: 10, w: 100, h: 50 }
    })
    expect(sets('strokeStyle')).toContain(DEFAULT_PALETTE.accent)
    expect(calls.some((c) => c.name === 'strokeRect' && c.args[0] === 10)).toBe(true)
  })
})

describe('category badge', () => {
  it('draws the category on a categorised card, in its colour, and nothing on an uncategorised one', () => {
    const nodes = [
      merged(R, 1, 1),
      change(R, 2, {
        createdAt: new Date(NOW - 0.5 * 86_400_000).toISOString(),
        category: 'bug',
        categorySource: 'rule'
      }),
      issue(R, 3)
    ]
    const { texts, sets, stats } = frame(nodes)
    expect(stats.nodesDrawn).toBe(3)
    expect(texts().filter((t) => t === 'bug')).toHaveLength(1)
    expect(sets('fillStyle')).toContain('#f87171')
    const plain = frame([nodes[0], { ...nodes[1], category: undefined, categorySource: undefined }, nodes[2]])
    const badges = ['bug', 'feature', 'design', 'future', '?']
    expect(plain.texts().some((t) => badges.includes(t))).toBe(false)
  })
})

describe('depends-on edges', () => {
  it('end in an arrowhead at what the dependent needs; related edges do not', () => {
    const a = issue(R, 1)
    const b = issue(R, 2)
    const arrows = (kind: 'depends-on' | 'related') => {
      const layout = computeLayout({ nodes: [a, b], edges: [edge(a, b, kind)], workstreams: [], now: NOW })
      const { stats, calls } = draw(sceneOf(layout, [a, b]), a.id)
      expect(stats.edgesDrawn).toBe(1)
      return calls.filter((c) => c.name === 'closePath').length
    }
    expect(arrows('depends-on')).toBe(arrows('related') + 1)
  })
})

describe('stacks and pairs', () => {
  const bottom = change(R, 20)
  const top = change(R, 21, { state: 'draft' })
  const mate = change('demo-org/app', 5)
  const lone = change(R, 22)
  const nodes = [bottom, top, mate, lone]
  const layout = computeLayout({
    nodes,
    edges: [edge(top, bottom, 'base'), edge(bottom, mate, 'paired')],
    workstreams: [],
    now: NOW
  })
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const drawn = (visible: Set<string>, scale = 1) => {
    const scene = buildScene(layout, byId, visible, new Set(), scale)
    const p = layout.nodes.get(bottom.id)!
    const { stats, texts } = draw(scene, { tx: 600 - p.x * scale, ty: 300 - p.y * scale, scale })
    return { stats, texts: texts() }
  }

  it('frames a stack with two members on screen, labelled, and badges position and pairs at full detail', () => {
    const { stats, texts } = drawn(new Set(byId.keys()))
    expect(stats.stacksDrawn).toBe(1)
    expect(texts).toContain('stack · 2')
    expect(texts).toContain('1/2')
    expect(texts).toContain('2/2')
    expect(texts).toContain('⇄ app#5')
    expect(texts).toContain('⇄ engine#20')
  })

  it('labels the frame but drops the badges at compact detail, and frames nothing with one member shown', () => {
    const compact = drawn(new Set(byId.keys()), 0.5)
    expect(compact.stats.stacksDrawn).toBe(1)
    expect(compact.texts).toContain('stack · 2')
    expect(compact.texts).not.toContain('1/2')
    expect(compact.texts.some((t) => t.startsWith('⇄'))).toBe(false)
    expect(drawn(new Set([bottom.id, mate.id, lone.id])).stats.stacksDrawn).toBe(0)
  })
})

describe('goal tree cards', () => {
  const p = plan('plans/auth.md')
  const inA = issue(R, 10, { workstreams: ['a'] })
  const doneA = task('t-done', { workstreams: ['a'], state: 'done' })
  const goal = stream('g', 'Closed beta', { status: 'active' })
  const auth = stream('a', 'Auth', { parentId: 'g', plan: p.id })
  const nodes = [p, inA, doneA]
  const layout = computeLayout({ nodes, edges: [], workstreams: [goal, auth], now: NOW })
  const gCard = treeCardId(OPEN_REGION, 'g')
  const aCard = treeCardId(OPEN_REGION, 'a')

  it('the scene always shows tree cards: lit while an item in focus feeds them, faded otherwise', () => {
    const s = sceneOf(layout, nodes, [p.id])
    expect(s.visible.has(gCard)).toBe(true)
    expect(s.dimmed.has(gCard)).toBe(false)
    const card = layout.nodes.get(gCard)!
    expect(s.hit.at(card.x + 5, card.y + 5)).toBe(gCard)
    const none = sceneOf(layout, nodes, [inA.id, doneA.id])
    expect(none.dimmed.has(gCard)).toBe(true)
    expect(hitAt(none, card.x + 5, card.y + 5)).toBeNull()
  })

  it('draws a card with its name and its progress inside the region, a link to its parent and links from items', () => {
    const scene = sceneOf(layout, nodes)
    const { texts, stats } = draw(scene, gCard)
    expect(texts()).toContain('Closed beta')
    expect(texts()).toContain('Auth')
    expect(texts()).toContain(progressLabel(layout.tree.progress.get(gCard)))
    expect(stats.treeLinksDrawn).toBe(1)
    expect(layout.tree.members.map((m) => m.to)).toEqual(layout.tree.members.map(() => aCard))
    expect(stats.memberLinksDrawn).toBe(layout.tree.members.length)
  })
})
