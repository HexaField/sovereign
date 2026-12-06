// The axis and the concept outline — pure. The axis (Goals | Concepts) decides which tree the Tree panel shows
// and how the Outline groups. In Concepts the Tree panel lists the mental-model pages with their open/all
// counts, and a pick (`filters.concepts`) focuses the canvas, Kanban and Outline on the nodes placed under it.

import type { ConceptRef, ConceptTree, ForgeFilters, WorkNode } from '@sovereign/core'
import { conceptKey, leafState } from '@sovereign/core/forge'

export type Axis = 'goals' | 'concepts'

export const parseAxis = (v: string | null | undefined): Axis => (v === 'concepts' ? 'concepts' : 'goals')

const axisKey = (membrane: string): string => `sovereign:forge:axis:${membrane}`

/** The membrane's axis, as the browser stored it. */
export function loadAxis(membrane: string): Axis {
  try {
    return parseAxis(localStorage.getItem(axisKey(membrane)))
  } catch {
    return 'goals'
  }
}

export function saveAxis(membrane: string, axis: Axis): void {
  try {
    localStorage.setItem(axisKey(membrane), axis)
  } catch {
    /* storage is full or blocked: the axis lasts until the page reloads */
  }
}

/** Nodes whose concept is "no page fits". */
export const CONCEPT_NONE = '#none'
/** Nodes with no concept yet. */
export const CONCEPT_UNPLACED = '#unplaced'

export const CONCEPT_NONE_LABEL = 'Not in the mental models'
export const CONCEPT_UNPLACED_LABEL = 'Not placed yet'

/** The key a node files under: its page's `conceptKey`, or one of the two special keys. */
export function nodeConceptKey(n: Pick<WorkNode, 'concept'>): string {
  const c: ConceptRef | undefined = n.concept
  if (!c) return CONCEPT_UNPLACED
  return 'none' in c ? CONCEPT_NONE : conceptKey(c)
}

export interface ConceptRow {
  /** `conceptKey`, or a special key. */
  key: string
  title: string
  depth: number
  /** Open and all items under the page, its subtree included (cancelled ones count for neither). */
  open: number
  all: number
  special: boolean
}

interface PageNode {
  key: string
  title: string
  children: PageNode[]
}

/** Each tree's pages as a forest, children in index order; a page whose parent is missing becomes a root. */
function forest(trees: ConceptTree[]): PageNode[] {
  const roots: PageNode[] = []
  for (const t of trees) {
    const byId = new Map(
      t.pages.map((p) => [
        p.id,
        { key: conceptKey({ repo: t.repo, page: p.id }), title: p.title, children: [] as PageNode[] }
      ])
    )
    for (const p of t.pages) {
      const node = byId.get(p.id)!
      const parent = p.parent && p.parent !== p.id ? byId.get(p.parent) : undefined
      ;(parent ? parent.children : roots).push(node)
    }
  }
  return roots
}

const subtreeKeys = (n: PageNode, out = new Set<string>()): Set<string> => {
  out.add(n.key)
  for (const c of n.children) subtreeKeys(c, out)
  return out
}

export interface ConceptPageLine {
  key: string
  title: string
  depth: number
  /** The page's key and the keys of every page below it. */
  keys: Set<string>
}

/** The pages of the trees in index order, depth first, each with its subtree's keys. */
export function conceptPages(trees: ConceptTree[]): ConceptPageLine[] {
  const out: ConceptPageLine[] = []
  const walk = (p: PageNode, depth: number): void => {
    out.push({ key: p.key, title: p.title, depth, keys: subtreeKeys(p) })
    for (const c of p.children) walk(c, depth + 1)
  }
  for (const r of forest(trees)) walk(r, 0)
  return out
}

/** The pages of the trees in index order, depth first, each with its counts; then the two special rows when they have items. */
export function conceptRows(trees: ConceptTree[], nodes: WorkNode[]): ConceptRow[] {
  const own = new Map<string, { open: number; all: number }>()
  for (const n of nodes) {
    const leaf = leafState(n)
    if (leaf === undefined || leaf === 'cancelled') continue
    const c = own.get(nodeConceptKey(n)) ?? { open: 0, all: 0 }
    c.all++
    if (leaf === 'open') c.open++
    own.set(nodeConceptKey(n), c)
  }
  const count = (keys: Iterable<string>): { open: number; all: number } => {
    const sum = { open: 0, all: 0 }
    for (const k of keys) {
      const c = own.get(k)
      if (c) {
        sum.open += c.open
        sum.all += c.all
      }
    }
    return sum
  }
  const rows: ConceptRow[] = conceptPages(trees).map((p) => ({
    key: p.key,
    title: p.title,
    depth: p.depth,
    ...count(p.keys),
    special: false
  }))
  for (const [key, title] of [
    [CONCEPT_NONE, CONCEPT_NONE_LABEL],
    [CONCEPT_UNPLACED, CONCEPT_UNPLACED_LABEL]
  ] as const) {
    const c = count([key])
    if (c.all) rows.push({ key, title, depth: 0, ...c, special: true })
  }
  return rows
}

/** The Tree button's text in the Concepts axis. */
export const conceptButtonLabel = (f: ForgeFilters): string =>
  f.concepts?.length ? `Concepts (${f.concepts.length} picked)` : 'Concepts'

/** Add the page to the pick, or take it out; an emptied pick is removed. */
export function toggleConcept(f: ForgeFilters, key: string): ForgeFilters {
  const cur = f.concepts ?? []
  const next = cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]
  return next.length ? { ...f, concepts: next } : clearConcepts(f)
}

export function clearConcepts(f: ForgeFilters): ForgeFilters {
  const { concepts: _drop, ...rest } = f
  return rest
}

/** The pages a pick covers: each picked page and every page below it, and the special keys as they are. */
export function pickedKeys(picks: string[], trees: ConceptTree[]): Set<string> {
  const out = new Set<string>()
  const visit = (n: PageNode, inPick: boolean): void => {
    const on = inPick || picks.includes(n.key)
    if (on) out.add(n.key)
    for (const c of n.children) visit(c, on)
  }
  for (const r of forest(trees)) visit(r, false)
  for (const k of picks) if (k === CONCEPT_NONE || k === CONCEPT_UNPLACED) out.add(k)
  return out
}

/** The nodes the picked pages focus on, or null when none is picked. */
export function conceptFocus(f: ForgeFilters, trees: ConceptTree[], nodes: WorkNode[]): Set<string> | null {
  if (!f.concepts?.length) return null
  const keys = pickedKeys(f.concepts, trees)
  return new Set(nodes.filter((n) => keys.has(nodeConceptKey(n))).map((n) => n.id))
}

/** Two focuses together: a node must be in both. */
export function intersectFocus(a: Set<string> | null, b: Set<string> | null): Set<string> | null {
  if (!a) return b
  if (!b) return a
  return new Set([...a].filter((id) => b.has(id)))
}

export interface ConceptChoice {
  /** `repo:page` for a page, '' for "No page fits". */
  value: string
  label: string
}

/**
 * The Concept select's pages, in index order, by their path below the tree's root: "Sync › Peers".
 * The root page keeps its own title. The repo leads only when the membrane has several trees: the
 * select is narrow, and a repeated prefix would push the page's own name out of sight.
 */
export function conceptChoices(trees: ConceptTree[]): ConceptChoice[] {
  const out: ConceptChoice[] = []
  for (const t of trees) {
    const byId = new Map(t.pages.map((p) => [p.id, p]))
    for (const p of t.pages) {
      const names: string[] = []
      const seen = new Set<string>()
      for (
        let cur: typeof p | undefined = p;
        cur && !seen.has(cur.id);
        cur = cur.parent ? byId.get(cur.parent) : undefined
      ) {
        seen.add(cur.id)
        names.unshift(cur.title)
      }
      const path = names.length > 1 ? names.slice(1) : names
      out.push({
        value: conceptKey({ repo: t.repo, page: p.id }),
        label: (trees.length > 1 ? [t.repo, ...path] : path).join(' › ')
      })
    }
  }
  return out
}

/** The select's value for a node's concept: a page key, '#none', or '' when not placed. */
export const conceptValue = (n: Pick<WorkNode, 'concept'>): string => {
  const k = nodeConceptKey(n)
  return k === CONCEPT_UNPLACED ? '' : k
}

/** A select value back into a ConceptRef, resolved against the trees (the repo may hold ':' in a path, so match, not split). */
export function conceptFromValue(value: string, trees: ConceptTree[]): ConceptRef | null {
  if (value === CONCEPT_NONE) return { none: true }
  for (const t of trees) {
    const page = t.pages.find((p) => conceptKey({ repo: t.repo, page: p.id }) === value)
    if (page) return { repo: t.repo, page: page.id }
  }
  return null
}
