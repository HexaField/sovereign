// Canvas renderer. Draws one frame of a Scene into a 2D context: the past, one band per
// milestone region with its header, branch lines, edges, the goal tree, bands and nodes inside
// the viewport only.
// Pure apart from the context it draws into; ForgeCanvas decides when.

import type { AgentOverlay, WorkNode, WorkStream } from '@sovereign/core'
import { categoryBadge } from './card-model.js'
import { NODE_H, type PlacedNode, type Rect } from './layout.js'
import { detailFor, type Detail } from './lod.js'
import { isConflict, type Ruler } from './ruler.js'
import { anchorOf, type Scene } from './scene.js'
import {
  CI_COLORS,
  EPIC_STATUS_COLORS,
  PAIRED_COLOR,
  RELATED_CARD,
  REVIEW_COLORS,
  REVIEW_GLYPHS,
  STACK_FRAME,
  STATE_COLORS,
  edgeStyle,
  initials,
  reviewSummary,
  ringFor,
  CHANGES_REQUESTED_RING,
  CONFLICT_EDGE,
  DIMMED,
  MEMBER_LINK,
  NEEDED_SOONER,
  OUTSIDE_CARD,
  REGION_TINTS,
  TREE_LINK,
  type Palette
} from './style.js'
import { progressLabel } from './tree-model.js'
import { visibleWorld, type Viewport } from './viewport.js'

export interface FrameInput {
  scene: Scene
  vp: Viewport
  /** CSS pixels. */
  width: number
  height: number
  dpr: number
  palette: Palette
  overlays: Map<string, AgentOverlay>
  selectedId: string | null
  hoverId: string | null
  /** ms, drives the subagent pulse. */
  time: number
  /** Edges touching these ids draw highlighted. */
  highlight?: Set<string>
  /** The ruler's marks: each open card's priority, each region's open cards in focus. */
  marks?: Pick<Ruler, 'priority' | 'inFocus'>
  /** Cards picked together (shift-click, box): outlined as selected. */
  selection?: Set<string>
  /** The selection box being drawn, in CSS pixels. */
  box?: Rect
  /** Leave these cards and their lines out (a drag's base layer). */
  skip?: Set<string>
  /** Draw only these cards and their lines, over what is there (a drag in flight). */
  only?: Set<string>
  /** A scratch layer the size of the frame: faded cards go there, then onto the frame blurred. */
  dimLayer?: CanvasRenderingContext2D
}

export interface FrameStats {
  nodesDrawn: number
  edgesDrawn: number
  bandsDrawn: number
  treeLinksDrawn: number
  memberLinksDrawn: number
  /** Frames behind PR stacks with two or more members on screen. */
  stacksDrawn: number
  /** A visible ring pulses: the caller keeps animating. */
  animating: boolean
}

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rr, y)
  ctx.lineTo(x + w - rr, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr)
  ctx.lineTo(x + w, y + h - rr)
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h)
  ctx.lineTo(x + rr, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr)
  ctx.lineTo(x, y + rr)
  ctx.quadraticCurveTo(x, y, x + rr, y)
  ctx.closePath()
}

const truncCache = new Map<string, string>()

function fitText(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  const key = `${ctx.font}\u0000${max}\u0000${text}`
  const hit = truncCache.get(key)
  if (hit !== undefined) return hit
  let out = text
  if (ctx.measureText(text).width > max) {
    let lo = 0
    let hi = text.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (ctx.measureText(text.slice(0, mid) + '…').width <= max) lo = mid
      else hi = mid - 1
    }
    out = text.slice(0, lo) + '…'
  }
  if (truncCache.size > 5000) truncCache.clear()
  truncCache.set(key, out)
  return out
}

/** Kind icon, 12×12 at (x, y), stroked in `color`. */
function kindIcon(ctx: CanvasRenderingContext2D, kind: WorkNode['kind'], x: number, y: number, color: string): void {
  ctx.save()
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = 1.4
  ctx.setLineDash([])
  switch (kind) {
    case 'change': {
      // Pull request: two commits joined, an arrow into the second.
      ctx.beginPath()
      ctx.arc(x + 3, y + 2.5, 1.8, 0, Math.PI * 2)
      ctx.moveTo(x + 3 + 1.8, y + 9.5)
      ctx.arc(x + 3, y + 9.5, 1.8, 0, Math.PI * 2)
      ctx.moveTo(x + 3, y + 4.3)
      ctx.lineTo(x + 3, y + 7.7)
      ctx.moveTo(x + 10.8, y + 9.5)
      ctx.arc(x + 9, y + 9.5, 1.8, 0, Math.PI * 2)
      ctx.moveTo(x + 9, y + 7.7)
      ctx.lineTo(x + 9, y + 3)
      ctx.lineTo(x + 6.5, y + 3)
      ctx.stroke()
      break
    }
    case 'issue':
      ctx.beginPath()
      ctx.arc(x + 6, y + 6, 5, 0, Math.PI * 2)
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(x + 6, y + 6, 1.4, 0, Math.PI * 2)
      ctx.fill()
      break
    case 'branch':
      ctx.beginPath()
      ctx.moveTo(x + 3, y + 1)
      ctx.lineTo(x + 3, y + 11)
      ctx.moveTo(x + 3, y + 8)
      ctx.quadraticCurveTo(x + 9, y + 8, x + 9, y + 3.5)
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(x + 9, y + 2.5, 1.6, 0, Math.PI * 2)
      ctx.fill()
      break
    case 'plan':
      ctx.strokeRect(x + 2, y + 0.5, 8, 11)
      ctx.beginPath()
      ctx.moveTo(x + 4, y + 4)
      ctx.lineTo(x + 8, y + 4)
      ctx.moveTo(x + 4, y + 6.5)
      ctx.lineTo(x + 8, y + 6.5)
      ctx.moveTo(x + 4, y + 9)
      ctx.lineTo(x + 7, y + 9)
      ctx.stroke()
      break
    case 'task':
    default:
      ctx.strokeRect(x + 1.5, y + 1.5, 9, 9)
      ctx.beginPath()
      ctx.moveTo(x + 3.5, y + 6)
      ctx.lineTo(x + 5.5, y + 8)
      ctx.lineTo(x + 9, y + 3.5)
      ctx.stroke()
  }
  ctx.restore()
}

/**
 * An item card's text: its label, else its title. At full detail the number leads; zoomed out
 * (compact) the text alone, so a card reads by its name as a tree card does.
 */
export function nodeLabel(n: Pick<WorkNode, 'number' | 'label' | 'title'>, detail: Detail): string {
  const num = n.number !== undefined ? `#${n.number}` : ''
  const title = n.label || n.title || num
  if (detail !== 'full') return title
  return num && title !== num ? `${num} ${title}` : title
}

/** Text size of a card's name zoomed out (compact): larger than at full detail, on up to two lines. */
export const COMPACT_TEXT_PX = 15

/** Split `text` into at most `lines` lines no wider than `max`; the last one ends in … when text is left over. */
export function wrapText(ctx: CanvasRenderingContext2D, text: string, max: number, lines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  const out: string[] = []
  let i = 0
  while (i < words.length && out.length < lines) {
    let line = words[i++]
    while (i < words.length && ctx.measureText(`${line} ${words[i]}`).width <= max) line += ` ${words[i++]}`
    out.push(line)
  }
  if (!out.length) return []
  const last = out.length - 1
  out[last] = fitText(ctx, i < words.length ? `${out[last]} ${words.slice(i).join(' ')}` : out[last], max)
  for (let k = 0; k < last; k++) out[k] = fitText(ctx, out[k], max)
  return out
}

/** A card's name zoomed out: up to two lines, centred on the card's height, from `x` to `right`. */
function compactName(ctx: CanvasRenderingContext2D, text: string, p: PlacedNode, x: number, right: number): void {
  const lines = wrapText(ctx, text, right - x, 2)
  const lh = COMPACT_TEXT_PX + 2
  const top = p.y + p.h / 2 - ((lines.length - 1) * lh) / 2
  lines.forEach((l, i) => ctx.fillText(l, x, top + i * lh))
}

/** "repo#N" without the owner, from the node or, when it is not loaded, its id. */
function shortRef(n: WorkNode | undefined, id: string): string {
  if (n?.repo && n.number !== undefined) return `${n.repo.split('/').pop()}#${n.number}`
  return id.split('/').pop() ?? id
}

/** A small outlined badge ending at `right`, centred on `cy`; returns the width it takes with its gap. */
function pill(ctx: CanvasRenderingContext2D, text: string, right: number, cy: number, color: string): number {
  ctx.font = `600 9px ${FONT}`
  const w = ctx.measureText(text).width + 8
  roundRect(ctx, right - w, cy - 6, w, 12, 3)
  ctx.fillStyle = `${color}22`
  ctx.fill()
  ctx.strokeStyle = color
  ctx.lineWidth = 1
  ctx.stroke()
  ctx.fillStyle = color
  ctx.fillText(text, right - w + 4, cy)
  return w + 4
}

function drawNode(
  ctx: CanvasRenderingContext2D,
  n: WorkNode,
  p: PlacedNode,
  f: FrameInput,
  detail: Detail,
  dim: boolean
): boolean {
  const { palette } = f
  const selected = f.selectedId === p.id || !!f.selection?.has(p.id)
  const hover = f.hoverId === p.id
  const planned = n.state === 'planned'
  const stateColor = dim ? DIMMED.color : (STATE_COLORS[n.state] ?? palette.muted)
  const ring = dim ? null : ringFor(n, f.overlays.get(p.id))

  if (ring?.color) {
    const pulse = ring.pulse ? 0.5 + 0.5 * Math.sin(f.time / 260) : 1
    ctx.save()
    ctx.strokeStyle = ring.color
    ctx.globalAlpha = ring.pulse ? 0.35 + 0.65 * pulse : 1
    ctx.lineWidth = ring.pulse ? 2 + 2 * pulse : 2.5
    ctx.setLineDash([])
    roundRect(ctx, p.x - 4, p.y - 4, p.w + 8, p.h + 8, 10)
    ctx.stroke()
    ctx.restore()
  }
  if (ring?.changesRequested) {
    ctx.save()
    ctx.strokeStyle = CHANGES_REQUESTED_RING.color
    ctx.lineWidth = 2.5
    ctx.setLineDash(CHANGES_REQUESTED_RING.dash)
    roundRect(ctx, p.x - 4, p.y - 4, p.w + 8, p.h + 8, 10)
    ctx.stroke()
    ctx.restore()
  }

  roundRect(ctx, p.x, p.y, p.w, p.h, 7)
  ctx.fillStyle = palette.raised
  ctx.fill()
  const outside = p.outside && !dim
  ctx.setLineDash(
    outside
      ? OUTSIDE_CARD.dash
      : p.related
        ? RELATED_CARD.dash
        : n.state === 'draft' || n.kind === 'plan' || n.kind === 'task'
          ? [4, 3]
          : []
  )
  ctx.lineWidth = selected ? 2 : outside ? 1.5 : 1
  ctx.strokeStyle = selected
    ? palette.accent
    : hover
      ? palette.text
      : outside
        ? OUTSIDE_CARD.color
        : p.related && !dim
          ? RELATED_CARD.color
          : palette.border
  ctx.stroke()
  ctx.setLineDash([])

  // State stripe.
  ctx.fillStyle = stateColor
  roundRect(ctx, p.x, p.y, 4, p.h, 2)
  ctx.fill()

  // Needed sooner than its milestone: an amber corner.
  if (n.milestone?.neededSooner && !dim) {
    ctx.fillStyle = NEEDED_SOONER
    ctx.beginPath()
    ctx.moveTo(p.x + p.w - 12, p.y)
    ctx.lineTo(p.x + p.w - 3, p.y)
    ctx.quadraticCurveTo(p.x + p.w, p.y, p.x + p.w, p.y + 3)
    ctx.lineTo(p.x + p.w, p.y + 12)
    ctx.closePath()
    ctx.fill()
  }

  if (detail === 'dot') return !!ring?.pulse

  // Zoomed out the icon sits beside the name, on the card's middle.
  kindIcon(ctx, n.kind, p.x + 10, detail === 'compact' ? p.y + p.h / 2 - 6 : p.y + 8, stateColor)
  ctx.textBaseline = 'middle'
  const right = p.x + p.w - 8
  // Badges from the right: CI dot, review state, category.
  let badgeX = right
  const ci = !dim && n.ci ? CI_COLORS[n.ci] : null
  if (ci) {
    ctx.beginPath()
    ctx.arc(badgeX - 4, p.y + 14, 4, 0, Math.PI * 2)
    ctx.fillStyle = ci
    ctx.fill()
    badgeX -= 14
  }
  const review = dim ? null : reviewSummary(n)
  if (review) {
    ctx.fillStyle = REVIEW_COLORS[review]
    ctx.font = `700 11px ${FONT}`
    ctx.fillText(REVIEW_GLYPHS[review], badgeX - 8, p.y + 14)
    badgeX -= 14
  }
  const category = categoryBadge(n)
  if (category) {
    ctx.font = `600 9px ${FONT}`
    const w = ctx.measureText(category.label).width + 8
    roundRect(ctx, badgeX - w, p.y + 8, w, 12, 3)
    ctx.fillStyle = dim ? palette.border : category.bg
    ctx.fill()
    ctx.fillStyle = dim ? DIMMED.color : category.fg
    ctx.fillText(category.label, badgeX - w + 4, p.y + 14)
    badgeX -= w + 6
  }
  ctx.fillStyle = dim ? DIMMED.color : planned ? palette.muted : palette.text
  if (detail === 'compact') {
    ctx.font = planned ? `italic 500 ${COMPACT_TEXT_PX}px ${FONT}` : `600 ${COMPACT_TEXT_PX}px ${FONT}`
    compactName(ctx, nodeLabel(n, detail), p, p.x + 28, badgeX)
    return !!ring?.pulse
  }
  ctx.font = planned ? `italic 500 12px ${FONT}` : `600 12px ${FONT}`
  ctx.fillText(fitText(ctx, nodeLabel(n, detail), badgeX - (p.x + 28)), p.x + 28, p.y + 14)

  if (detail === 'full') {
    // Assignee initials, bottom right.
    let ax = right
    for (const a of n.assignees.slice(0, 3)) {
      ctx.beginPath()
      ctx.arc(ax - 8, p.y + p.h - 12, 8, 0, Math.PI * 2)
      ctx.fillStyle = palette.border
      ctx.fill()
      ctx.fillStyle = dim ? DIMMED.color : palette.text
      ctx.font = `600 8px ${FONT}`
      ctx.textAlign = 'center'
      ctx.fillText(initials(a), ax - 8, p.y + p.h - 12)
      ctx.textAlign = 'left'
      ax -= 18
    }
    // Stack position and pairs, right to left before the initials.
    const { stacks } = f.scene.layout
    const stack = stacks.stackOf.get(p.id)
    if (stack)
      ax -= pill(ctx, `${stacks.position.get(p.id)}/${stack.members.length}`, ax, p.y + p.h - 12, STACK_FRAME.color)
    const pairs = stacks.pairs.get(p.id)
    if (pairs) {
      const label = pairs.map((id) => shortRef(f.scene.nodesById.get(id), id)).join(' ')
      ax -= pill(ctx, `⇄ ${label}`, ax, p.y + p.h - 12, PAIRED_COLOR)
    }
    // The priority inside its region, first on the second line.
    let sx = p.x + 12
    const rank = dim ? undefined : f.marks?.priority.get(p.id)
    if (rank !== undefined) {
      ctx.font = `600 9px ${FONT}`
      sx += pill(ctx, String(rank), sx + ctx.measureText(String(rank)).width + 8, p.y + p.h - 12, palette.accent)
    }
    const sub = [n.paused ? 'Paused' : '', n.repo?.split('/').pop(), n.branch?.head, n.status]
      .filter(Boolean)
      .join(' · ')
    ctx.font = `11px ${FONT}`
    ctx.fillStyle = dim ? DIMMED.color : palette.muted
    ctx.fillText(fitText(ctx, sub, ax - sx), sx, p.y + p.h - 12)
  }
  return !!ring?.pulse
}

/**
 * A goal-tree card: the stream's name, status stripe and border, and (at full
 * detail) its progress inside the region as a bar, done/total and the blocked
 * count. A plan's stream gets the plan icon; a hand-made one a diamond.
 */
function drawStreamCard(
  ctx: CanvasRenderingContext2D,
  s: WorkStream,
  p: PlacedNode,
  f: FrameInput,
  detail: Detail,
  dim: boolean
): void {
  const { palette } = f
  const selected = f.selectedId === p.id || !!f.selection?.has(p.id)
  const hover = f.hoverId === p.id
  const color = dim ? DIMMED.color : (EPIC_STATUS_COLORS[s.status]?.fg ?? palette.muted)
  roundRect(ctx, p.x, p.y, p.w, p.h, 7)
  ctx.fillStyle = palette.raised
  ctx.fill()
  ctx.setLineDash([])
  ctx.lineWidth = selected ? 2.5 : 1.5
  ctx.strokeStyle = selected ? palette.accent : hover ? palette.text : dim ? palette.border : TREE_LINK.color
  ctx.stroke()
  ctx.fillStyle = color
  roundRect(ctx, p.x, p.y, 4, p.h, 2)
  ctx.fill()
  if (detail === 'dot') return

  const iy = detail === 'full' ? p.y + 8 : p.y + p.h / 2 - 6
  if (s.plan) kindIcon(ctx, 'plan', p.x + 10, iy, color)
  else {
    ctx.beginPath()
    ctx.moveTo(p.x + 16, iy)
    ctx.lineTo(p.x + 22, iy + 6)
    ctx.lineTo(p.x + 16, iy + 12)
    ctx.lineTo(p.x + 10, iy + 6)
    ctx.closePath()
    ctx.fillStyle = color
    ctx.fill()
  }
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.fillStyle = dim ? DIMMED.color : palette.text
  if (detail !== 'full') {
    ctx.font = `700 ${COMPACT_TEXT_PX}px ${FONT}`
    compactName(ctx, s.name, p, p.x + 28, p.x + p.w - 8)
    return
  }
  ctx.font = `600 12px ${FONT}`
  ctx.fillText(fitText(ctx, s.name, p.w - 36), p.x + 28, p.y + 14)

  const prog = f.scene.layout.tree.progress.get(p.id)
  const barX = p.x + 12
  const barY = p.y + p.h - 15
  const barW = 70
  roundRect(ctx, barX, barY, barW, 5, 2.5)
  ctx.fillStyle = palette.border
  ctx.fill()
  if (prog && prog.total && prog.done) {
    roundRect(ctx, barX, barY, Math.max(5, (barW * prog.done) / prog.total), 5, 2.5)
    ctx.fillStyle = dim ? DIMMED.color : '#22c55e'
    ctx.fill()
  }
  ctx.font = `11px ${FONT}`
  ctx.fillStyle = dim ? DIMMED.color : palette.muted
  const label = progressLabel(prog) || 'no leaves'
  const labelX = barX + barW + 8
  ctx.fillText(label, labelX, barY + 2.5)
  if (prog?.blocked) {
    ctx.fillStyle = dim ? DIMMED.color : NEEDED_SOONER
    ctx.fillText(`⛔${prog.blocked}`, labelX + ctx.measureText(label).width + 8, barY + 2.5)
  }
}

export function drawFrame(ctx: CanvasRenderingContext2D, f: FrameInput): FrameStats {
  const { scene, vp, width, height, dpr, palette } = f
  const { layout } = scene
  const detail = detailFor(vp.scale)
  const stats: FrameStats = {
    nodesDrawn: 0,
    edgesDrawn: 0,
    bandsDrawn: 0,
    treeLinksDrawn: 0,
    memberLinksDrawn: 0,
    stacksDrawn: 0,
    animating: false
  }
  // A drag draws its cards (`only`) over a base drawn once without them (`skip`).
  const { only, skip } = f
  const drawsCard = (id: string): boolean => (only ? only.has(id) : !skip?.has(id))
  const drawsLine = (a: string, b: string): boolean =>
    only ? only.has(a) || only.has(b) : !skip?.has(a) && !skip?.has(b)
  const faded = (id: string): boolean => scene.dimmed.has(id)
  const world = (): void => ctx.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.tx, dpr * vp.ty)
  const view = visibleWorld(vp, width, height)
  const vx1 = view.x + view.w
  const vy1 = view.y + view.h
  const offView = (x0: number, y0: number, x1: number, y1: number): boolean =>
    Math.max(x0, x1) < view.x || Math.min(x0, x1) > vx1 || Math.max(y0, y1) < view.y || Math.min(y0, y1) > vy1

  if (!only) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.globalAlpha = 1
    ctx.fillStyle = palette.bg
    ctx.fillRect(0, 0, width, height)
    world()

    // The past, left of now; one tinted band per milestone region right of it.
    ctx.fillStyle = palette.past
    if (view.x < 0) ctx.fillRect(view.x, view.y, Math.min(0, vx1) - view.x, view.h)
    layout.regions.forEach((r, i) => {
      if (r.x1 < view.x || r.x0 > vx1) return
      ctx.fillStyle = REGION_TINTS[i % REGION_TINTS.length]
      ctx.fillRect(r.x0, view.y, r.x1 - r.x0, view.h)
    })

    // "Now" divider.
    if (view.x <= 0 && vx1 >= 0) {
      ctx.strokeStyle = palette.accent
      ctx.lineWidth = 1.5 / vp.scale
      ctx.setLineDash([6 / vp.scale, 4 / vp.scale])
      ctx.beginPath()
      ctx.moveTo(0, view.y)
      ctx.lineTo(0, vy1)
      ctx.stroke()
      ctx.setLineDash([])
    }

    // Branch lines (the past).
    for (const b of layout.branches) {
      if (!scene.visible.has(b.nodeId) || scene.collapsed.bandOf.has(b.nodeId)) continue
      if (b.y < view.y || b.y > vy1 || b.x1 < view.x || b.x0 > vx1) continue
      const n = scene.nodesById.get(b.nodeId)
      ctx.globalAlpha = faded(b.nodeId) ? 0.2 : 0.8
      ctx.strokeStyle = faded(b.nodeId) ? DIMMED.color : n ? STATE_COLORS[n.state] : palette.muted
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(b.x0, b.y)
      ctx.lineTo(b.x1, b.y)
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(b.x0, b.y, 3.5, 0, Math.PI * 2)
      ctx.fillStyle = ctx.strokeStyle
      ctx.fill()
      if (b.clipped && detail !== 'dot') {
        ctx.fillStyle = palette.muted
        ctx.font = `10px ${FONT}`
        ctx.textBaseline = 'bottom'
        ctx.fillText('‹ older', b.x0 + 6, b.y - 3)
      }
    }
    ctx.globalAlpha = 1
  } else world()

  // Stack frames, behind the edges and nodes: around the stack's members on
  // the canvas (out of a band), when two or more are. Their labels go on top
  // of the nodes, after them, so a row above never hides one.
  const pad = STACK_FRAME.pad
  // Labels stay legible when zoomed out to compact.
  const labelPx = Math.min(16, Math.max(9, 7 / vp.scale))
  const stackLabels: { text: string; x: number; y: number; alpha: number }[] = []
  for (const stack of only ? [] : layout.stacks.stacks) {
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    let shown = 0
    let allFaded = true
    for (const id of stack.members) {
      const p = layout.nodes.get(id)
      if (!p || !scene.visible.has(id) || scene.collapsed.bandOf.has(id)) continue
      shown++
      if (!faded(id)) allFaded = false
      x0 = Math.min(x0, p.x)
      y0 = Math.min(y0, p.y)
      x1 = Math.max(x1, p.x + p.w)
      y1 = Math.max(y1, p.y + p.h)
    }
    if (shown < 2 || x1 + pad < view.x || x0 - pad > vx1 || y1 + pad < view.y || y0 - pad - labelPx > vy1) continue
    const alpha = allFaded ? 0.3 : 1
    roundRect(ctx, x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad, 12)
    ctx.fillStyle = STACK_FRAME.color
    ctx.globalAlpha = STACK_FRAME.fillAlpha * alpha
    ctx.fill()
    ctx.strokeStyle = STACK_FRAME.color
    ctx.globalAlpha = STACK_FRAME.strokeAlpha * alpha
    ctx.lineWidth = 1.5 / vp.scale
    ctx.stroke()
    if (detail !== 'dot') stackLabels.push({ text: `stack · ${stack.members.length}`, x: x0, y: y0 - pad, alpha })
    stats.stacksDrawn++
  }
  ctx.globalAlpha = 1

  // Edges. A constant width on screen at every zoom; zoomed out to dots,
  // `references` (the bulk of a busy repo) only for highlighted nodes, so the
  // structure stays readable. A prerequisite right of its needer draws red.
  const zoomedOut = detail === 'dot'
  for (const e of layout.edges) {
    const hot = f.highlight?.has(e.from) || f.highlight?.has(e.to)
    if (zoomedOut && e.kind === 'references' && !hot) continue
    if (!drawsLine(e.from, e.to)) continue
    const a = anchorOf(scene, e.from)
    const b = anchorOf(scene, e.to)
    if (!a || !b || a === b) continue
    if (offView(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x + a.w, b.x + b.w), Math.max(a.y + a.h, b.y + b.h)))
      continue
    const fade = faded(e.from) || faded(e.to)
    const base = edgeStyle(e, scene.nodesById.get(e.to))
    const s = !fade && isConflict(e, layout.nodes, scene.nodesById) ? { ...base, ...CONFLICT_EDGE } : base
    ctx.globalAlpha = fade ? 0.12 : hot ? 1 : 0.55
    ctx.strokeStyle = fade ? DIMMED.color : s.color
    ctx.lineWidth = (hot ? s.width + 1 : s.width) / vp.scale
    ctx.setLineDash(s.dash.map((d) => d / vp.scale))
    // Leave from the side facing the other end.
    const forward = b.x >= a.x + a.w
    const backward = b.x + b.w <= a.x
    const x1 = forward ? a.x + a.w : backward ? a.x : a.x + a.w / 2
    const y1 = forward || backward ? a.y + a.h / 2 : b.y > a.y ? a.y + a.h : a.y
    const x2 = forward ? b.x : backward ? b.x + b.w : b.x + b.w / 2
    const y2 = forward || backward ? b.y + b.h / 2 : b.y > a.y ? b.y : b.y + b.h
    const side = forward || backward
    const dx = side ? Math.max(30, Math.abs(x2 - x1) / 2) * (forward ? 1 : -1) : 0
    const dy = side ? 0 : Math.max(20, Math.abs(y2 - y1) / 2) * (y2 > y1 ? 1 : -1)
    // The curve's last control point, which also aims the arrowhead.
    const cx = x2 - dx
    const cy = y2 - dy
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.bezierCurveTo(x1 + dx, y1 + dy, cx, cy, x2, y2)
    ctx.stroke()
    if (s.arrow) {
      const len = 9 / vp.scale
      const t = Math.atan2(y2 - cy, x2 - cx)
      ctx.setLineDash([])
      ctx.fillStyle = ctx.strokeStyle
      ctx.beginPath()
      ctx.moveTo(x2, y2)
      ctx.lineTo(x2 - len * Math.cos(t - 0.45), y2 - len * Math.sin(t - 0.45))
      ctx.lineTo(x2 - len * Math.cos(t + 0.45), y2 - len * Math.sin(t + 0.45))
      ctx.closePath()
      ctx.fill()
    }
    stats.edgesDrawn++
  }
  ctx.setLineDash([])
  ctx.globalAlpha = 1

  // Item → its stream's card, then child card → parent card: teal, faded with their cards.
  const link = (from: string, to: string, alpha: number, dash: number[]): boolean => {
    const a = layout.nodes.get(from)
    const b = layout.nodes.get(to)
    if (!a || !b || !drawsLine(from, to)) return false
    const x1 = a.x + a.w
    const y1 = a.y + a.h / 2
    const x2 = b.x
    const y2 = b.y + b.h / 2
    if (offView(x1, y1, x2, y2)) return false
    ctx.globalAlpha = faded(from) || faded(to) ? alpha * 0.25 : alpha
    ctx.setLineDash(dash.map((d) => d / vp.scale))
    const dx = Math.max(20, Math.abs(x2 - x1) / 2) * (x2 >= x1 ? 1 : -1)
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.bezierCurveTo(x1 + dx, y1, x2 - dx, y2, x2, y2)
    ctx.stroke()
    return true
  }
  ctx.strokeStyle = MEMBER_LINK.color
  ctx.lineWidth = MEMBER_LINK.width / vp.scale
  for (const m of layout.tree.members) {
    if (!scene.visible.has(m.from) || scene.collapsed.bandOf.has(m.from)) continue
    if (link(m.from, m.to, MEMBER_LINK.alpha, m.related ? MEMBER_LINK.relatedDash : [])) stats.memberLinksDrawn++
  }
  ctx.strokeStyle = TREE_LINK.color
  ctx.lineWidth = TREE_LINK.width / vp.scale
  for (const t of layout.tree.links) if (link(t.from, t.to, 0.85, [])) stats.treeLinksDrawn++
  ctx.setLineDash([])
  ctx.globalAlpha = 1

  // Bands (zoomed out past).
  if (!only)
    scene.collapsed.bands.forEach((band) => {
      if (band.x + band.w < view.x || band.x > vx1 || band.y + band.h < view.y || band.y > vy1) return
      roundRect(ctx, band.x + 3, band.y, band.w - 6, band.h, 6)
      ctx.fillStyle = 'rgba(168,85,247,0.16)'
      ctx.fill()
      ctx.strokeStyle = 'rgba(168,85,247,0.45)'
      ctx.lineWidth = 1 / vp.scale
      ctx.stroke()
      ctx.save()
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const sx = (band.x + band.w / 2) * vp.scale + vp.tx
      const sy = (band.y + Math.min(band.h, NODE_H * 2) / 2) * vp.scale + vp.ty
      ctx.fillStyle = palette.text
      ctx.font = `600 11px ${FONT}`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(String(band.count), sx, sy)
      ctx.restore()
      stats.bandsDrawn++
    })

  // Nodes, via the hit index (bands excluded); a drag's cards directly, the index is stale for them.
  // Faded cards first, under the lit ones: into `dimLayer` when given, then blurred onto the frame.
  const ids = only ? [...only].filter((id) => scene.visible.has(id)) : scene.hit.inRect(view.x, view.y, view.w, view.h)
  const draw = (target: CanvasRenderingContext2D, id: string): void => {
    const p = layout.nodes.get(id)
    const s = p?.stream ? layout.tree.cards.get(id) : undefined
    const n = scene.nodesById.get(id)
    if (p && s) drawStreamCard(target, s, p, f, detail, faded(id))
    else if (p && n) {
      if (drawNode(target, n, p, f, detail, faded(id))) stats.animating = true
    } else return
    stats.nodesDrawn++
  }
  const dimIds = ids.filter((id) => faded(id) && drawsCard(id))
  const dl = f.dimLayer
  if (dimIds.length && dl) {
    dl.setTransform(1, 0, 0, 1, 0, 0)
    dl.clearRect(0, 0, dl.canvas.width, dl.canvas.height)
    dl.setTransform(dpr * vp.scale, 0, 0, dpr * vp.scale, dpr * vp.tx, dpr * vp.ty)
    for (const id of dimIds) draw(dl, id)
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.globalAlpha = DIMMED.alpha
    ctx.filter = `blur(${DIMMED.blur * dpr}px)`
    ctx.drawImage(dl.canvas, 0, 0)
    ctx.restore()
  } else if (dimIds.length) {
    ctx.globalAlpha = DIMMED.alpha
    for (const id of dimIds) draw(ctx, id)
    ctx.globalAlpha = 1
  }
  for (const id of ids) if (!faded(id) && drawsCard(id)) draw(ctx, id)
  ctx.globalAlpha = 1

  // Stack labels, on the frames' top borders.
  ctx.font = `600 ${labelPx}px ${FONT}`
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  for (const l of stackLabels) {
    const w = ctx.measureText(l.text).width + 8
    const h = labelPx + 4
    ctx.globalAlpha = l.alpha
    roundRect(ctx, l.x, l.y - h / 2, w, h, 4)
    ctx.fillStyle = palette.bg
    ctx.fill()
    ctx.strokeStyle = STACK_FRAME.color
    ctx.lineWidth = 1 / vp.scale
    ctx.stroke()
    ctx.fillStyle = STACK_FRAME.color
    ctx.fillText(l.text, l.x + 4, l.y)
  }
  ctx.globalAlpha = 1

  // Screen-space overlays on top: region headers, the past and now labels, the selection box.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  if (!only) drawRegionHeaders(ctx, f)
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.font = `600 10px ${FONT}`
  const nowSx = vp.tx
  if (!only && nowSx > 0 && nowSx < width) {
    ctx.fillStyle = palette.accent
    ctx.fillText('NOW', nowSx + 6, height - 12)
    ctx.fillStyle = palette.muted
    ctx.textAlign = 'right'
    ctx.fillText('← PAST', nowSx - 6, height - 12)
    ctx.textAlign = 'left'
  }
  if (f.box) {
    ctx.fillStyle = `${palette.accent}22`
    ctx.fillRect(f.box.x, f.box.y, f.box.w, f.box.h)
    ctx.strokeStyle = palette.accent
    ctx.lineWidth = 1
    ctx.setLineDash([4, 3])
    ctx.strokeRect(f.box.x, f.box.y, f.box.w, f.box.h)
    ctx.setLineDash([])
  }
  return stats
}

/** The height of a region's header, in CSS pixels. */
export const HEADER_H = 40

/**
 * Each region's header, held at the top of the screen over its band: the milestone's name and
 * note, and its open and done counts (with the open cards in focus when a focus narrows them).
 */
function drawRegionHeaders(ctx: CanvasRenderingContext2D, f: FrameInput): void {
  const { vp, width, palette } = f
  const inFocus = f.scene.dimmed.size ? f.marks?.inFocus : undefined
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  for (const r of f.scene.layout.regions) {
    const sx0 = Math.max(0, r.x0 * vp.scale + vp.tx)
    const sx1 = Math.min(width, r.x1 * vp.scale + vp.tx)
    if (sx1 - sx0 < 24) continue
    ctx.globalAlpha = 0.92
    ctx.fillStyle = palette.bg
    ctx.fillRect(sx0, 0, sx1 - sx0, HEADER_H)
    ctx.globalAlpha = 1
    ctx.fillStyle = TREE_LINK.color
    ctx.fillRect(sx0, HEADER_H - 2, sx1 - sx0, 2)
    const max = sx1 - sx0 - 16
    const x = sx0 + 8
    ctx.font = `700 12px ${FONT}`
    ctx.fillStyle = palette.text
    const name = fitText(ctx, r.name, max)
    ctx.fillText(name, x, 13)
    const counts = [`${r.open} open`, `${r.done} done`]
    if (inFocus) counts.push(`${inFocus.get(r.id) ?? 0} in focus`)
    const countX = x + ctx.measureText(name).width + 10
    ctx.font = `11px ${FONT}`
    ctx.fillStyle = palette.muted
    if (countX < x + max) ctx.fillText(fitText(ctx, counts.join(' · '), x + max - countX), countX, 13)
    if (r.note) ctx.fillText(fitText(ctx, r.note, max), x, 29)
  }
}
