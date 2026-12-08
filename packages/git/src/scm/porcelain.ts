// Parsers for git's NUL-separated (-z) outputs: `status --porcelain=v2`,
// `diff --numstat` and `diff --name-status`. With -z a path is never quoted
// and may hold spaces, tabs or newlines.

import type { ScmChange, ScmCounts } from './types.js'

export interface StatusEntry {
  kind: 'changed' | 'renamed' | 'unmerged' | 'untracked'
  /** Index (X) and work tree (Y) status letters; '.' = unchanged. Untracked: '??' */
  xy: string
  path: string
  /** Renamed or copied: the path it came from */
  origPath?: string
}

export interface PorcelainStatus {
  /** sha, or undefined in a repo without commits */
  oid?: string
  /** null = detached */
  branch: string | null
  upstream?: string
  /** Present only when the upstream exists */
  ab?: { ahead: number; behind: number }
  entries: StatusEntry[]
}

/** The first `n` space-separated fields of `line`, then the rest unsplit (a path may hold spaces). */
function fields(line: string, n: number): { head: string[]; rest: string } {
  const head: string[] = []
  let i = 0
  for (let k = 0; k < n; k++) {
    const j = line.indexOf(' ', i)
    if (j < 0) return { head, rest: '' }
    head.push(line.slice(i, j))
    i = j + 1
  }
  return { head, rest: line.slice(i) }
}

/** `git status --porcelain=v2 --branch -z` */
export function parsePorcelainV2(out: string): PorcelainStatus {
  const tokens = out.split('\0')
  const res: PorcelainStatus = { branch: null, entries: [] }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (!t) continue
    if (t.startsWith('# ')) {
      const { head, rest } = fields(t, 2)
      const key = head[1]
      if (key === 'branch.oid') res.oid = rest === '(initial)' ? undefined : rest
      else if (key === 'branch.head') res.branch = rest === '(detached)' ? null : rest
      else if (key === 'branch.upstream') res.upstream = rest
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(rest)
        if (m) res.ab = { ahead: Number(m[1]), behind: Number(m[2]) }
      }
      continue
    }
    const type = t[0]
    if (type === '1') {
      const { head, rest } = fields(t, 8)
      res.entries.push({ kind: 'changed', xy: head[1], path: rest })
    } else if (type === '2') {
      const { head, rest } = fields(t, 9)
      res.entries.push({ kind: 'renamed', xy: head[1], path: rest, origPath: tokens[++i] })
    } else if (type === 'u') {
      const { head, rest } = fields(t, 10)
      res.entries.push({ kind: 'unmerged', xy: head[1], path: rest })
    } else if (type === '?') {
      res.entries.push({ kind: 'untracked', xy: '??', path: t.slice(2) })
    }
  }
  return res
}

export function countsOf(entries: StatusEntry[]): ScmCounts {
  const c: ScmCounts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
  for (const e of entries) {
    if (e.kind === 'untracked') c.untracked++
    else if (e.kind === 'unmerged') c.conflicted++
    else {
      if (e.xy[0] !== '.') c.staged++
      if (e.xy[1] !== '.') c.unstaged++
    }
  }
  return c
}

/** A status letter of `git status` / `git diff --name-status` as a change status. */
export function statusOfLetter(letter: string): ScmChange['status'] {
  switch (letter[0]) {
    case 'A':
    case 'C':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'U':
      return 'conflicted'
    default:
      return 'modified'
  }
}

export interface NumstatEntry {
  path: string
  oldPath?: string
  additions: number
  deletions: number
  binary: boolean
}

/** `git diff --numstat -z`: `a\td\tpath\0`, or for a rename `a\td\t\0old\0new\0`; binary files show `-\t-`. */
export function parseNumstatZ(out: string): NumstatEntry[] {
  const tokens = out.split('\0')
  const res: NumstatEntry[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (!t) continue
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(t)
    if (!m) continue
    const binary = m[1] === '-' && m[2] === '-'
    const additions = binary ? 0 : Number(m[1])
    const deletions = binary ? 0 : Number(m[2])
    if (m[3] === '') {
      const oldPath = tokens[++i]
      const path = tokens[++i]
      res.push({ path, oldPath, additions, deletions, binary })
    } else {
      res.push({ path: m[3], additions, deletions, binary })
    }
  }
  return res
}

export interface NameStatusEntry {
  status: ScmChange['status']
  path: string
  oldPath?: string
}

/** `git diff --name-status -z`: `M\0path\0`, `R100\0old\0new\0`, `C75\0src\0dst\0`. */
export function parseNameStatusZ(out: string): NameStatusEntry[] {
  const tokens = out.split('\0')
  const res: NameStatusEntry[] = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (!t) continue
    const letter = t[0]
    if (letter === 'R' || letter === 'C') {
      const oldPath = tokens[++i]
      const path = tokens[++i]
      res.push(letter === 'R' ? { status: 'renamed', path, oldPath } : { status: 'added', path })
    } else {
      res.push({ status: statusOfLetter(letter), path: tokens[++i] })
    }
  }
  return res
}
