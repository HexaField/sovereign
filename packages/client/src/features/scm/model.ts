// Pure helpers over the `scm` contract shapes, shared by the Git tab and the Diff tab.

import type { DiffHunk, DiffLine } from '../diff/diff-parser.js'
import type { ScmAgainst, ScmChange, ScmCheckout, ScmHunk, ScmScope } from './types.js'

export const orgScope = (orgId: string): ScmScope => `org:${orgId}`
export const threadScope = (threadKey: string): ScmScope => `thread:${threadKey}`

/** The base branch's short name: `origin/main` → `main`. */
export function baseBranchName(baseRef: string | null): string | null {
  if (!baseRef) return null
  const slash = baseRef.indexOf('/')
  return slash > 0 && !baseRef.startsWith('refs/') ? baseRef.slice(slash + 1) : baseRef.replace(/^refs\/heads\//, '')
}

/** A checkout on its base branch shows its uncommitted work; a feature branch shows the branch against its base. */
export function defaultAgainst(c: Pick<ScmCheckout, 'branch' | 'baseRef'>): ScmAgainst {
  const base = baseBranchName(c.baseRef)
  if (!base || c.branch === base) return 'uncommitted'
  return 'base'
}

export function dirtyCount(c: Pick<ScmCheckout, 'counts'>): number {
  const n = c.counts
  return n.staged + n.unstaged + n.untracked + n.conflicted
}

/** "2 staged, 1 modified" or "✓ Clean". */
export function changeSummary(c: Pick<ScmCheckout, 'counts'>): { text: string; clean: boolean } {
  const n = c.counts
  const parts: string[] = []
  if (n.staged > 0) parts.push(`${n.staged} staged`)
  if (n.unstaged > 0) parts.push(`${n.unstaged} modified`)
  if (n.untracked > 0) parts.push(`${n.untracked} untracked`)
  if (n.conflicted > 0) parts.push(`${n.conflicted} conflicted`)
  if (parts.length === 0) return { text: '✓ Clean', clean: true }
  return { text: parts.join(', '), clean: false }
}

export interface UncommittedSections {
  conflicted: ScmChange[]
  staged: ScmChange[]
  unstaged: ScmChange[]
  untracked: ScmChange[]
}

/** The Git tab's sections from an `against=uncommitted` change list. */
export function splitUncommitted(changes: ScmChange[]): UncommittedSections {
  const out: UncommittedSections = { conflicted: [], staged: [], unstaged: [], untracked: [] }
  for (const c of changes) {
    if (c.status === 'conflicted') out.conflicted.push(c)
    else if (c.status === 'untracked') out.untracked.push(c)
    else if (c.staged) out.staged.push(c)
    else out.unstaged.push(c)
  }
  return out
}

export interface CheckoutGroup {
  /** The main repo's path. */
  root: string
  /** The main checkout, when the scope lists it. */
  main: ScmCheckout | null
  worktrees: ScmCheckout[]
}

/** Worktrees under their main repo, in the order the scope lists them. */
export function groupCheckouts(checkouts: ScmCheckout[]): CheckoutGroup[] {
  const groups = new Map<string, CheckoutGroup>()
  for (const c of checkouts) {
    let g = groups.get(c.repoRoot)
    if (!g) {
      g = { root: c.repoRoot, main: null, worktrees: [] }
      groups.set(c.repoRoot, g)
    }
    if (c.isWorktree) g.worktrees.push(c)
    else g.main = c
  }
  return [...groups.values()]
}

/** A label per checkout id: its name, or `<parent dir>/<name>` when another listed checkout has the same name. */
export function checkoutLabels(checkouts: Array<Pick<ScmCheckout, 'id' | 'name' | 'path'>>): Map<string, string> {
  const count = new Map<string, number>()
  for (const c of checkouts) count.set(c.name, (count.get(c.name) ?? 0) + 1)
  const labels = new Map<string, string>()
  for (const c of checkouts) {
    const parent = c.path.replace(/\/+$/, '').split('/').slice(-2, -1)[0]
    labels.set(c.id, (count.get(c.name) ?? 0) > 1 && parent ? `${parent}/${c.name}` : c.name)
  }
  return labels
}

/** The text after a hunk's `@@ … @@` (the enclosing function), whether or not the server kept the markers. */
export function hunkContext(header: string): string {
  const m = header.match(/^@@ [^@]* @@ ?(.*)$/)
  return (m ? m[1] : header).trim()
}

/** Server hunks as the diff renderers' hunks, with line numbers. */
export function toDiffHunks(hunks: ScmHunk[]): DiffHunk[] {
  return hunks.map((h) => {
    let oldLine = h.oldStart
    let newLine = h.newStart
    const lines: DiffLine[] = []
    for (const raw of h.lines) {
      const mark = raw.charAt(0)
      const content = raw.slice(1)
      if (mark === '+') lines.push({ type: 'add', content, newLine: newLine++ })
      else if (mark === '-') lines.push({ type: 'del', content, oldLine: oldLine++ })
      else if (mark === '\\') lines.push({ type: 'header', content: raw })
      else lines.push({ type: 'context', content, oldLine: oldLine++, newLine: newLine++ })
    }
    return {
      header: hunkContext(h.header),
      oldStart: h.oldStart,
      oldCount: h.oldLines,
      newStart: h.newStart,
      newCount: h.newLines,
      lines
    }
  })
}

export function fileName(path: string): string {
  return path.split('/').pop() ?? path
}

export function fileDir(path: string): string {
  const parts = path.split('/')
  return parts.length > 1 ? parts.slice(0, -1).join('/') + '/' : ''
}
