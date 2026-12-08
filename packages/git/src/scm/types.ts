// The repo model shared with the client (Phase 2 contract, "one repo model").
// A checkout is a repo root or one of its worktrees on disk; its id is
// base64url(realpath). A scope is a thread's repos or an org's checkouts.

export type ScmScope = `thread:${string}` | `org:${string}`

export interface ScmCounts {
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
}

export interface ScmPr {
  number: number
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  ci: 'passing' | 'failing' | 'pending' | 'unknown'
}

export interface ScmCheckout {
  /** base64url(realpath) */
  id: string
  /** Absolute path */
  path: string
  /** The main repo's path (same as path for a main checkout) */
  repoRoot: string
  /** Directory name */
  name: string
  isWorktree: boolean
  /** null = detached */
  branch: string | null
  /** sha; '' in a repo without commits */
  head: string
  /** e.g. "origin/main"; null when unknown */
  baseRef: string | null
  /** Commits on HEAD not in merge-base(HEAD, baseRef) */
  ahead: number
  behind: number
  counts: ScmCounts
  /** From the work graph, never a second GitHub call */
  pr: ScmPr | null
  /** Path gone from disk (listed, not an error) */
  missing?: true
}

export interface ScmStatus {
  scope: ScmScope
  checkouts: ScmCheckout[]
  generatedAt: string
}

export type ScmAgainst = 'uncommitted' | 'base' | `commit:${string}`

export interface ScmChange {
  path: string
  /** Renames */
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted' | 'untracked'
  /** Only for against=uncommitted */
  staged?: boolean
  additions: number
  deletions: number
  binary?: true
}

export interface ScmChanges {
  checkout: string
  against: ScmAgainst
  /** The sha the changes are taken from: the merge base (base), the first parent (commit:) */
  base?: string
  changes: ScmChange[]
}

/** `lines` keep their ' ', '+', '-', '\' prefix */
export interface ScmHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export interface ScmFileDiff {
  checkout: string
  against: ScmAgainst
  file: string
  oldPath?: string
  binary?: true
  hunks: ScmHunk[]
}

/** An error with the HTTP status the routes answer it with. */
export class ScmError extends Error {
  readonly status: 400 | 404 | 500
  constructor(message: string, status: 400 | 404 | 500) {
    super(message)
    this.name = 'ScmError'
    this.status = status
  }
}

/** The checkout id: base64url of its real path. */
export function checkoutIdOf(realPath: string): string {
  return Buffer.from(realPath, 'utf8').toString('base64url')
}

export function isScmScope(value: unknown): value is ScmScope {
  return typeof value === 'string' && /^(thread|org):./.test(value)
}
