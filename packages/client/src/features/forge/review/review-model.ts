// The review of a change on its card, as plain functions: the description's What,
// Why and How, the change map's steps, which symbols the graph draws, and which
// hunks of a patch the diff pane shows.

import type {
  ChangeGraph,
  ChangeMapReview,
  ChangeUnit,
  DiffEdge,
  DiffSymbol
} from '@sovereign/graphcoder-core/contract'
import { parseDiff, type DiffHunk } from '../../diff/diff-parser.js'

// ── The card's tabs ─────────────────────────────────────────────────────

export type CardTab = 'overview' | 'review' | 'graph'

/** A change's tabs. Other nodes have only the Overview, and no tab bar. */
export const CARD_TABS: ReadonlyArray<{ id: CardTab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'review', label: 'Review' },
  { id: 'graph', label: 'Graph diff' }
]

const TAB_KEY = 'sovereign:forge:card-tab'

/** A change has the Review and Graph diff tabs, whatever its structure: Review needs only the description. */
export const hasReviewTabs = (node: { kind: string }): boolean => node.kind === 'change'

/** The tab a node's card shows: the chosen one on a change, else Overview. */
export const shownTab = (node: { kind: string }, chosen: CardTab): CardTab =>
  hasReviewTabs(node) && CARD_TABS.some((t) => t.id === chosen) ? chosen : 'overview'

/** Review and Graph diff are the tabs that need room; the Overview does not. The card's size does not depend on it. */
export const isReviewTab = (tab: CardTab): boolean => tab === 'review' || tab === 'graph'

const EXPANDED_KEY = 'sovereign:forge:card-expanded'

/** Whether the card is expanded (covers the panel; a phone sheet fills the screen). Collapsed is the default. */
export function loadCardExpanded(): boolean {
  try {
    return localStorage.getItem(EXPANDED_KEY) === '1'
  } catch {
    return false
  }
}

export function saveCardExpanded(expanded: boolean): void {
  try {
    localStorage.setItem(EXPANDED_KEY, expanded ? '1' : '0')
  } catch {
    /* storage is full or blocked: the size lasts until the page reloads */
  }
}

const COMPUTING = 'Computing the graph. It shows here when it is ready.'

/**
 * Why the Graph diff tab has no graph: from the node's structure (`node`), then from the cache read once the node's is
 * ready (`cached`). Empty when there is a graph to draw, or while the cache read loads.
 */
export function graphNotice(
  node: { state: string; error?: string } | undefined,
  cached: { state: string; error?: string } | undefined
): string {
  if (!node) return 'No graph: Sovereign computes one only for an open pull request in a repo it has a local copy of.'
  const s = node.state === 'ready' ? cached : node
  if (!s || s.state === 'ready') return ''
  return s.state === 'failed' ? `Could not compute the graph: ${s.error}` : COMPUTING
}

const short = (sha: string): string => sha.slice(0, 8)

/**
 * A note for the graph on screen (the structure at head `shown`) when the node has moved on to another head: the new
 * head is computing, or its structure failed. The old graph stays until the new one is ready. Empty when the graph on
 * screen is the node's own.
 */
export function newerHeadNote(
  node: { state: string; head: string; error?: string } | undefined,
  shown: string
): string {
  if (!node || !node.head || node.head === shown) return ''
  if (node.state === 'failed')
    return `Could not compute the graph of the newer head ${short(node.head)}: ${node.error}. Showing ${short(shown)}.`
  return `A newer head ${short(node.head)} is being computed. Showing ${short(shown)} until it is ready.`
}

export function loadCardTab(): CardTab {
  try {
    const v = localStorage.getItem(TAB_KEY)
    return CARD_TABS.find((t) => t.id === v)?.id ?? 'overview'
  } catch {
    return 'overview'
  }
}

export function saveCardTab(tab: CardTab): void {
  try {
    localStorage.setItem(TAB_KEY, tab)
  } catch {
    /* storage is full or blocked: the tab lasts until the page reloads */
  }
}

// ── The description ─────────────────────────────────────────────────────

/**
 * The text under the first `name` heading (levels 1 to 4), up to the next heading of the same or a higher level.
 * Headings inside code fences do not count. Null when there is no such heading.
 */
export function sectionOf(body: string, name: string): string | null {
  const wanted = new RegExp(`^(#{1,4})\\s+${name}\\b`, 'i')
  const out: string[] = []
  let level = 0
  let fence = ''
  for (const line of body.split(/\r?\n/)) {
    const mark = line.match(/^\s*(`{3,}|~{3,})/)?.[1]
    if (mark) {
      if (!fence) fence = mark
      else if (mark.startsWith(fence)) fence = ''
    } else if (!fence) {
      const heading = line.match(/^(#{1,6})\s/)
      if (level && heading && heading[1].length <= level) break
      const own = level ? null : line.match(wanted)
      if (own) {
        level = own[1].length
        continue
      }
    }
    if (level) out.push(line)
  }
  return level ? out.join('\n').trim() : null
}

/** What the Review tab shows: What, Why and How, else the whole body as "Description". Empty for an empty body. */
export function reviewSections(body: string): Array<{ title: string; text: string }> {
  if (!body.trim()) return []
  const parts = ['What', 'Why', 'How']
    .map((title) => ({ title, text: sectionOf(body, title) ?? '' }))
    .filter((p) => p.text)
  return parts.length ? parts : [{ title: 'Description', text: body.trim() }]
}

// ── The review steps ────────────────────────────────────────────────────

export interface ReviewStep {
  /** `s<i>` a shift, `g<i>` a group, `g<i>.<j>` one of its bullets, `other` the changes none of those holds */
  id: string
  level: 'shift' | 'group' | 'bullet' | 'other'
  /** Markdown */
  text: string
  /** The change units the step covers, each once */
  units: string[]
}

export interface StepBlock {
  heading: string
  steps: ReviewStep[]
}

const unique = (list: string[]): string[] => [...new Set(list)]

/**
 * "Mental model shifts", then "Change map": each group followed by its bullets. A group covers its bullets' units.
 * "Other changes" comes last and holds the units of the change that no shift or bullet holds, test code too, so every
 * part of the diff is in a step. `review` is null when there is no change map to read.
 */
export function stepBlocks(review: ChangeMapReview | null, units: ChangeUnit[]): StepBlock[] {
  const shifts: ReviewStep[] = (review?.shifts ?? []).map((s, i) => ({
    id: `s${i}`,
    level: 'shift',
    text: s.text,
    units: unique(s.units)
  }))
  const groups: ReviewStep[] = (review?.groups ?? []).flatMap((g, i): ReviewStep[] => [
    { id: `g${i}`, level: 'group', text: g.title, units: unique(g.steps.flatMap((s) => s.units)) },
    ...g.steps.map((s, j): ReviewStep => ({ id: `g${i}.${j}`, level: 'bullet', text: s.text, units: unique(s.units) }))
  ])
  const held = new Set([...shifts, ...groups].flatMap((s) => s.units))
  const left = units.filter((u) => !held.has(u.id)).map((u) => u.id)
  const other: ReviewStep[] = left.length ? [{ id: 'other', level: 'other', text: 'Not in any step', units: left }] : []
  return [
    { heading: 'Mental model shifts', steps: shifts },
    { heading: 'Change map', steps: groups },
    { heading: 'Other changes', steps: other }
  ].filter((b) => b.steps.length > 0)
}

export interface BindingStatus {
  tone: 'ok' | 'bad' | 'plain'
  text: string
  problems: string[]
}

export function bindingStatus(review: ChangeMapReview): BindingStatus {
  if (!review.bound) return { tone: 'plain', text: 'Matched from the text (no change-map block)', problems: [] }
  if (review.problems.length === 0) return { tone: 'ok', text: 'Bound to the code', problems: [] }
  return { tone: 'bad', text: 'The change map does not match the code', problems: review.problems }
}

// ── The graph ───────────────────────────────────────────────────────────

export interface VisibleGraph {
  symbols: DiffSymbol[]
  edges: DiffEdge[]
}

/**
 * What the graph draws. With a step's units: the symbols of those units (test code too), whatever holds them, and the
 * links between drawn symbols. Without: the changed symbols and the unchanged ends of their links, test code only when
 * `tests` is on, and whatever holds those.
 */
export function visibleGraph(graph: ChangeGraph, opts: { tests: boolean; units: Set<string> | null }): VisibleGraph {
  const byId = new Map(graph.symbols.map((s) => [s.id, s]))
  const shown = new Set<string>()
  const { units } = opts
  if (units) {
    for (const s of graph.symbols) if (s.unit && units.has(s.unit)) shown.add(s.id)
  } else {
    const passes = (id: string) => {
      const s = byId.get(id)
      return !!s && (opts.tests || !s.test)
    }
    for (const s of graph.symbols)
      if (passes(s.id) && s.status !== 'unchanged' && s.status !== 'container') shown.add(s.id)
    for (const e of graph.edges)
      if (passes(e.source) && passes(e.target)) {
        shown.add(e.source)
        shown.add(e.target)
      }
  }
  const holders = (id: string): string[] => {
    const out: string[] = []
    for (let p = byId.get(id)?.parent; p && byId.has(p) && !out.includes(p); p = byId.get(p)!.parent) out.push(p)
    return out
  }
  for (const id of [...shown]) for (const p of holders(id)) shown.add(p)
  return {
    symbols: graph.symbols.filter((s) => shown.has(s.id)),
    // A link between a holder and its own member says nothing the nesting does not.
    edges: graph.edges.filter(
      (e) =>
        shown.has(e.source) &&
        shown.has(e.target) &&
        !holders(e.source).includes(e.target) &&
        !holders(e.target).includes(e.source)
    )
  }
}

/** Symbols per status, for the legend; test code only when `tests` is on. */
export function statusCounts(graph: ChangeGraph, tests: boolean): Record<DiffSymbol['status'], number> {
  const out = { added: 0, changed: 0, moved: 0, removed: 0, unchanged: 0, container: 0 }
  for (const s of graph.symbols) if (tests || !s.test) out[s.status]++
  return out
}

// ── The diff pane ───────────────────────────────────────────────────────

/** What the diff pane shows: a symbol or a file picked in the graph, or the selected step's code. */
export type PaneTarget = { kind: 'symbol'; id: string } | { kind: 'file'; path: string } | { kind: 'step' }

/** Lines of one side of a file: the base side for removed code. */
export interface Span {
  line: number
  endLine: number
  side: 'old' | 'new'
}

export const symbolSpan = (s: { line: number; endLine: number; status: string }): Span => ({
  line: s.line,
  endLine: s.endLine,
  side: s.status === 'removed' ? 'old' : 'new'
})

/** Whether a hunk touches a span's lines. */
export function hunkHits(h: DiffHunk, span: Span): boolean {
  const start = span.side === 'old' ? h.oldStart : h.newStart
  const count = span.side === 'old' ? h.oldCount : h.newCount
  return start <= span.endLine && start + Math.max(0, count - 1) >= span.line
}

/** Whether a hunk adds or removes a line that none of the spans holds. */
function changesOutside(h: DiffHunk, spans: Span[]): boolean {
  const within = (line: number, side: Span['side']) =>
    spans.some((s) => s.side === side && line >= s.line && line <= s.endLine)
  // Where the new side stands: a removed line sits before this line there.
  let next = h.newStart
  return h.lines.some((l) => {
    if (l.newLine !== undefined) next = l.newLine + 1
    if (l.type === 'add') return !within(l.newLine!, 'new')
    if (l.type === 'del') return !within(l.oldLine!, 'old') && !within(next, 'new')
    return false
  })
}

/** The code of a step in one file. */
export interface StepFile {
  path: string
  /** The step's symbol units there; null when one has no line range, so the whole file shows */
  spans: Span[] | null
  /** The step has the file's unit: the changes outside every changed symbol */
  outside: boolean
  /** Every changed symbol of the file, whatever step it is in */
  symbols: Span[]
}

const unitSpan = (u: ChangeUnit): Span | null =>
  u.line === undefined ? null : symbolSpan({ line: u.line, endLine: u.endLine ?? u.line, status: u.status })

/** A step's units by file, in the order of the change's units. */
export function stepFiles(units: ChangeUnit[], stepUnits: Set<string>): StepFile[] {
  const byPath = new Map<string, StepFile>()
  for (const u of units) {
    if (!stepUnits.has(u.id)) continue
    let file = byPath.get(u.path)
    if (!file) {
      const symbols = units.flatMap((o) => (o.path === u.path && o.kind === 'symbol' ? (unitSpan(o) ?? []) : []))
      byPath.set(u.path, (file = { path: u.path, spans: [], outside: false, symbols }))
    }
    if (u.kind === 'file') file.outside = true
    else {
      const span = unitSpan(u)
      if (span) file.spans?.push(span)
      else file.spans = null
    }
  }
  return [...byPath.values()]
}

export function stepHunks(hunks: DiffHunk[], file: StepFile): DiffHunk[] {
  const { spans } = file
  if (!spans) return hunks
  return hunks.filter((h) => spans.some((s) => hunkHits(h, s)) || (file.outside && changesOutside(h, file.symbols)))
}

export interface FilePatch {
  status: 'added' | 'changed' | 'moved' | 'removed'
  binary: boolean
  /** The base path of a renamed file */
  renamedFrom?: string
  hunks: DiffHunk[]
}

/** One file's `git diff` text, from `diff --git`. */
export function parsePatch(text: string): FilePatch {
  // The final newline would otherwise read as one more context line.
  const file = parseDiff(text.replace(/\n$/, ''))[0]
  const head = text.split(/^@@ /m)[0]
  const renamedFrom = file?.renamed ? file.from : undefined
  const status = /^new file mode /m.test(head)
    ? 'added'
    : /^deleted file mode /m.test(head)
      ? 'removed'
      : renamedFrom
        ? 'moved'
        : 'changed'
  return { status, binary: !!file?.binary, renamedFrom, hunks: file?.hunks ?? [] }
}

/**
 * A file's entry in the patch map: null when too large to send, undefined when the file has no text change. The map is
 * keyed by the new path, so code removed from a renamed file is found by the path it had.
 */
export function patchOf(files: Record<string, string | null>, path: string): string | null | undefined {
  if (Object.prototype.hasOwnProperty.call(files, path)) return files[path]
  return Object.values(files).find((t) => t?.split(/^@@ /m)[0].includes(`\nrename from ${path}\n`))
}
