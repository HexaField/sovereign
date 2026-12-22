// Parsers for the git output behind a thread's review: `worktree list --porcelain -z`, `log` in a fixed format and
// `for-each-ref`. The service runs git; these only read what it printed.

import type { ScmGraphCommit, ScmGraphRef } from './types.js'

export interface ListedWorktree {
  path: string
  /** sha; '' for a bare entry */
  head: string
  /** Short branch name; null = detached or bare */
  branch: string | null
  prunable: boolean
  bare: boolean
}

/** `git worktree list --porcelain -z`: the main checkout first, then the linked worktrees. */
export function parseWorktreeList(out: string): ListedWorktree[] {
  const res: ListedWorktree[] = []
  let cur: ListedWorktree | null = null
  for (const t of out.split('\0')) {
    if (t.startsWith('worktree ')) {
      cur = { path: t.slice('worktree '.length), head: '', branch: null, prunable: false, bare: false }
      res.push(cur)
    } else if (!cur) continue
    else if (t.startsWith('HEAD ')) cur.head = t.slice('HEAD '.length)
    else if (t.startsWith('branch ')) cur.branch = t.slice('branch '.length).replace(/^refs\/heads\//, '')
    else if (t.startsWith('prunable')) cur.prunable = true
    else if (t === 'bare') cur.bare = true
  }
  return res
}

/** The `--format` of the commit log, fields split by US and commits by NUL (`-z`). */
export const LOG_FORMAT = '%H%x1f%P%x1f%an%x1f%aI%x1f%s'

/** `git log -z --format=LOG_FORMAT`, with no refs yet. */
export function parseLog(out: string): ScmGraphCommit[] {
  const commits: ScmGraphCommit[] = []
  for (const rec of out.split('\0')) {
    if (!rec) continue
    const [sha, parents, author, date, ...subject] = rec.replace(/^\n/, '').split('\x1f')
    if (!sha) continue
    commits.push({
      sha,
      parents: parents ? parents.split(' ') : [],
      author: author ?? '',
      date: date ?? '',
      subject: subject.join('\x1f'),
      refs: []
    })
  }
  return commits
}

/** The `--format` of `for-each-ref`: the ref's full name and the commit it names. */
export const REF_FORMAT = '%(refname)%1f%(objectname)%1f%(*objectname)'

/** `git for-each-ref refs/heads refs/remotes`: commit sha → the branches pointing at it. */
export function parseRefs(out: string, worktreeOf: (branch: string) => string | undefined): Map<string, ScmGraphRef[]> {
  const bySha = new Map<string, ScmGraphRef[]>()
  for (const line of out.split('\n')) {
    if (!line) continue
    const [full, object, peeled] = line.split('\x1f')
    if (!full) continue
    const sha = peeled || object
    let ref: ScmGraphRef
    if (full.startsWith('refs/heads/')) {
      const name = full.slice('refs/heads/'.length)
      const worktree = worktreeOf(name)
      ref = { name, kind: 'branch', ...(worktree ? { worktree } : {}) }
    } else if (full.startsWith('refs/remotes/')) {
      const name = full.slice('refs/remotes/'.length)
      if (name.endsWith('/HEAD')) continue
      ref = { name, kind: 'remote' }
    } else continue
    const list = bySha.get(sha)
    if (list) list.push(ref)
    else bySha.set(sha, [ref])
  }
  return bySha
}
