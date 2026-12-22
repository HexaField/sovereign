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

/** A branch to follow and the branch it is compared with: a PR's head and base. */
export interface ScmBranchSpec {
  head: string
  base: string
}

/** A worktree of a repo (the main checkout is one). `id` is its checkout id, for /changes and /diff. */
export interface ScmWorktree {
  id: string
  path: string
  isMain: boolean
  /** null = detached */
  branch: string | null
  head: string
  /** Files with uncommitted changes (staged, unstaged, untracked, conflicted) */
  uncommitted: number
}

export interface ScmBranchReview extends ScmBranchSpec {
  /** The sha the branch is at: its local ref, else `origin/<head>`; null when neither exists */
  tip: string | null
  /** The tip is `origin/<head>` because there is no local branch */
  remoteOnly: boolean
  /** The sha `head` and `base` fork at; null when a ref is missing or they share no history */
  mergeBase: string | null
  /** Commits on `head` not on `base`, and on `base` not on `head` */
  ahead: number
  behind: number
  /** The worktree that has `head` checked out (its `id`); null = none */
  worktree: string | null
}

/** A repo's worktrees and the state of the branches asked about. */
export interface ScmRepoReview {
  /** The main checkout's id; the graph route takes it */
  checkout: string
  path: string
  worktrees: ScmWorktree[]
  branches: ScmBranchReview[]
}

export interface ScmGraphRef {
  /** `feat/x`, `origin/feat/x` */
  name: string
  kind: 'branch' | 'remote'
  /** The worktree that has the branch checked out (its checkout id) */
  worktree?: string
}

export interface ScmGraphCommit {
  sha: string
  parents: string[]
  author: string
  /** ISO 8601 author date */
  date: string
  subject: string
  refs: ScmGraphRef[]
}

/** Commits from each branch tip back to its merge base (that commit included), newest first, parents after children. */
export interface ScmGraph {
  checkout: string
  commits: ScmGraphCommit[]
  /** More commits than the cap: the oldest were left out */
  truncated: boolean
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
