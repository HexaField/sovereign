// The repo model shared by the Git tab and the Diff tab (Phase 2 contract, `scm`). These shapes are the server's;
// change them only together with the server routes.

export type ScmScope = `thread:${string}` | `org:${string}`

export interface ScmCheckout {
  /** Server-issued: base64url(realpath of the checkout). Stable across restarts. */
  id: string
  /** Absolute path. */
  path: string
  /** The main repo's path (same as `path` for a main checkout). */
  repoRoot: string
  /** Directory name. */
  name: string
  isWorktree: boolean
  /** null = detached. */
  branch: string | null
  head: string
  /** e.g. "origin/main"; null when unknown. */
  baseRef: string | null
  ahead: number
  behind: number
  counts: { staged: number; unstaged: number; untracked: number; conflicted: number }
  /** From the work graph. */
  pr: {
    number: number
    url: string
    state: 'open' | 'draft' | 'merged' | 'closed'
    ci: 'passing' | 'failing' | 'pending' | 'unknown'
  } | null
  /** The path is gone from disk (listed, not an error). */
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
  /** Renames. */
  oldPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'conflicted' | 'untracked'
  /** Only for against=uncommitted. */
  staged?: boolean
  additions: number
  deletions: number
  binary?: true
}

export interface ScmChanges {
  checkout: string
  against: ScmAgainst
  base?: string
  changes: ScmChange[]
}

/** `lines` keep their ' ', '+', '-', '\' prefix. */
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

/** Server push on the `scm` channel: these checkouts' status may have changed. */
export interface ScmChangedMessage {
  type: 'scm.changed'
  scope: ScmScope
  checkouts: string[]
}

export interface ScmWorktree {
  /** The checkout id */
  id: string
  path: string
  isMain: boolean
  /** null = detached */
  branch: string | null
  head: string
  /** Files with uncommitted changes */
  uncommitted: number
}

export interface ScmBranchReview {
  head: string
  base: string
  /** null when the branch exists nowhere in the checkout */
  tip: string | null
  remoteOnly: boolean
  mergeBase: string | null
  ahead: number
  behind: number
  /** The checkout id of the worktree that has the head branch checked out */
  worktree: string | null
}

export interface ScmGraphRef {
  name: string
  kind: 'branch' | 'remote'
  /** The checkout id of the worktree that has the branch checked out */
  worktree?: string
}

export interface ScmGraphCommit {
  sha: string
  parents: string[]
  author: string
  date: string
  subject: string
  refs: ScmGraphRef[]
}

/** Newest first, every commit before its parents. */
export interface ScmGraph {
  checkout: string
  commits: ScmGraphCommit[]
  truncated: boolean
}
