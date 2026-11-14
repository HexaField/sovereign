// The repo model behind /api/scm: a scope's checkouts with their status, a
// checkout's changes against a base, and one file's diff split into hunks.
// Every git call goes through the shared git runner (interactive lane), with
// `--end-of-options` before revisions and `--literal-pathspecs` for paths.

import fs from 'node:fs'
import path from 'node:path'
import { isWithin, realpathNearest } from '@sovereign/files'
import { runGit, type RunGitOptions } from '@sovereign/primitives'
import { parseFileDiff } from './hunks.js'
import {
  countsOf,
  parseNameStatusZ,
  parseNumstatZ,
  parsePorcelainV2,
  statusOfLetter,
  type NumstatEntry,
  type StatusEntry
} from './porcelain.js'
import {
  checkoutIdOf,
  isScmScope,
  ScmError,
  type ScmAgainst,
  type ScmChange,
  type ScmChanges,
  type ScmCheckout,
  type ScmFileDiff,
  type ScmPr,
  type ScmScope,
  type ScmStatus
} from './types.js'

export type ScmGit = (cwd: string, args: string[], opts?: RunGitOptions) => Promise<string>

export interface ScmServiceDeps {
  /** A thread's repo view (pinned + touched in the window, on disk); undefined = unknown thread. */
  threadRepos(threadId: string): string[] | undefined | Promise<string[] | undefined>
  /** The repo paths of an org's projects; undefined = unknown org. */
  orgProjects(orgId: string): string[] | undefined
  /** Folders a checkout id may resolve under without a scope having listed it (org roots, workspace root). */
  roots(): string[]
  /** The PR a branch heads, from the work graph (never a forge call). */
  prFor?(checkoutPath: string, branch: string): ScmPr | null
  /** Default: runGit in the interactive lane. */
  git?: ScmGit
  /**
   * A cached status is reused while the git dir's stamp (HEAD, index, refs, packed-refs, config) holds,
   * nothing invalidated it, and it is younger than this: a work-tree edit changes no git file, and only
   * a watched checkout hears of one. Default 10 s.
   */
  cacheTtlMs?: number
  now?: () => number
}

/** A checkout as the watcher needs it. */
export interface ScmWatchTarget {
  id: string
  path: string
  gitDir: string
  commonDir: string
}

export interface ScmService {
  status(scope: string): Promise<ScmStatus>
  changes(checkoutId: string, against: unknown): Promise<ScmChanges>
  diff(checkoutId: string, against: unknown, file: unknown): Promise<ScmFileDiff>
  /** The checkouts of a scope that are on disk, with their git dirs; undefined = unknown scope. */
  watchTargets(scope: ScmScope): Promise<ScmWatchTarget[] | undefined>
  /** Drop a checkout's cached status (its work tree or git dir changed). */
  invalidate(checkoutPath: string): void
}

interface GitDirs {
  toplevel: string
  gitDir: string
  commonDir: string
  /** The main checkout of the repo */
  repoRoot: string
  isWorktree: boolean
}

interface Listed {
  path: string
  missing: boolean
  repoRoot?: string
  isWorktree?: boolean
}

type BaseStatus = Omit<ScmCheckout, 'pr'>

const AGAINST_COMMIT = /^commit:([0-9a-fA-F]{4,64})$/

/** Diff options every diff call shares: no colour, no external drivers. */
const DIFF_OPTS = ['--no-color', '--no-ext-diff', '--no-textconv']

/** Untracked files above this size are listed without a line count. */
const COUNT_LINES_MAX_BYTES = 4 * 1024 * 1024

export function parseAgainst(value: unknown): ScmAgainst {
  if (value === undefined || value === '') return 'uncommitted'
  if (value === 'uncommitted' || value === 'base') return value
  if (typeof value === 'string') {
    const m = AGAINST_COMMIT.exec(value)
    if (m) return `commit:${m[1].toLowerCase()}`
  }
  throw new ScmError(`invalid against: ${JSON.stringify(value)} (uncommitted, base or commit:<sha>)`, 400)
}

/** A repo-relative path a request names, refused when it could leave the checkout or reach the git dir. */
export function validateFile(file: unknown): string {
  if (typeof file !== 'string' || !file) throw new ScmError('file is required', 400)
  for (let i = 0; i < file.length; i++) {
    const c = file.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) throw new ScmError('invalid file: control character', 400)
  }
  if (file.startsWith('/') || /^[A-Za-z]:[\\/]/.test(file) || file.includes('\\')) {
    throw new ScmError(`invalid file: ${JSON.stringify(file)} is not a relative path`, 400)
  }
  const norm = path.posix.normalize(file)
  const parts = norm.split('/')
  if (norm === '.' || parts.includes('..') || parts.includes('.git')) {
    throw new ScmError(`invalid file: ${JSON.stringify(file)} leaves the checkout`, 400)
  }
  return norm
}

export function createScmService(deps: ScmServiceDeps): ScmService {
  const git: ScmGit = deps.git ?? ((cwd, args, opts) => runGit(cwd, args, { lane: 'interactive', ...opts }))
  const now = deps.now ?? Date.now
  const ttl = deps.cacheTtlMs ?? 10_000
  /** Real path → its git dirs; dropped when the checkout is gone or not a repo. */
  const dirsCache = new Map<string, Promise<GitDirs>>()
  const statusCache = new Map<string, { stamp: string; gen: number; at: number; value: BaseStatus }>()
  const generations = new Map<string, number>()
  /** Real paths some scope listed: a checkout outside the roots resolves once a scope has shown it. */
  const issued = new Set<string>()
  const emptyTrees = new Map<string, Promise<string>>()

  const trim = (s: string) => s.replace(/\n$/, '')

  function dirsOf(real: string): Promise<GitDirs> {
    let hit = dirsCache.get(real)
    if (!hit) {
      hit = readDirs(real)
      dirsCache.set(real, hit)
      hit.catch(() => dirsCache.delete(real))
    }
    return hit
  }

  async function readDirs(real: string): Promise<GitDirs> {
    const out = await git(real, [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir'
    ])
    const [toplevel, gitDir, commonDir] = out.split('\n')
    if (!toplevel || !gitDir || !commonDir) throw new Error(`not a work tree: ${real}`)
    const [top, gd, cd] = await Promise.all([toplevel, gitDir, commonDir].map((p) => fs.promises.realpath(p)))
    const isWorktree = gd !== cd
    const repoRoot = !isWorktree ? top : path.basename(cd) === '.git' ? path.dirname(cd) : cd
    return { toplevel: top, gitDir: gd, commonDir: cd, repoRoot, isWorktree }
  }

  /** A stat stamp of everything a commit, stage, checkout, fetch or rebase rewrites in the git dir. */
  async function stampOf(d: GitDirs): Promise<string> {
    const stat = (p: string) =>
      fs.promises.stat(p, { bigint: true }).then(
        (s) => `${s.mtimeNs}:${s.size}:${s.ino}`,
        () => '-'
      )
    const files = [
      d.gitDir,
      path.join(d.gitDir, 'HEAD'),
      path.join(d.gitDir, 'index'),
      path.join(d.commonDir, 'packed-refs'),
      path.join(d.commonDir, 'config')
    ]
    const parts = await Promise.all(files.map(stat))
    // A ref update renames a lock over the ref, so the mtime of the directory holding it moves.
    const dirs: string[] = []
    const walk = async (dir: string): Promise<void> => {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])
      dirs.push(dir)
      await Promise.all(entries.filter((e) => e.isDirectory()).map((e) => walk(path.join(dir, e.name))))
    }
    await walk(path.join(d.commonDir, 'refs'))
    dirs.sort()
    parts.push(...(await Promise.all(dirs.map(stat))))
    return parts.join('|')
  }

  function emptyTree(cwd: string, d: GitDirs): Promise<string> {
    let hit = emptyTrees.get(d.commonDir)
    if (!hit) {
      hit = git(cwd, ['hash-object', '-t', 'tree', '/dev/null']).then(trim)
      emptyTrees.set(d.commonDir, hit)
      hit.catch(() => emptyTrees.delete(d.commonDir))
    }
    return hit
  }

  async function porcelain(cwd: string, branch: boolean) {
    // --no-optional-locks: status never rewrites the index, so reading status never looks like a change.
    const args = ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all']
    if (branch) args.push('--branch')
    return parsePorcelainV2(await git(cwd, args))
  }

  async function originHead(cwd: string): Promise<string | null> {
    try {
      const ref = trim(await git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']))
      return ref || null
    } catch {
      return null
    }
  }

  async function computeStatus(real: string, d: GitDirs): Promise<BaseStatus> {
    const st = await porcelain(real, true)
    // The upstream when the branch tracks one that exists (`branch.ab` is absent for a gone upstream).
    let baseRef: string | null = st.upstream && st.ab ? st.upstream : await originHead(real)
    let ahead = 0
    let behind = 0
    if (baseRef && st.upstream === baseRef && st.ab) {
      ahead = st.ab.ahead
      behind = st.ab.behind
    } else if (baseRef && st.oid) {
      try {
        const out = trim(
          await git(real, ['rev-list', '--left-right', '--count', '--end-of-options', `${baseRef}...HEAD`])
        )
        const [l, r] = out.split(/\s+/).map(Number)
        behind = l || 0
        ahead = r || 0
      } catch {
        baseRef = null // origin/HEAD names a ref that is gone
      }
    }
    return {
      id: checkoutIdOf(real),
      path: real,
      repoRoot: d.repoRoot,
      name: path.basename(real),
      isWorktree: d.isWorktree,
      branch: st.branch,
      head: st.oid ?? '',
      baseRef,
      ahead,
      behind,
      counts: countsOf(st.entries)
    }
  }

  async function baseStatus(real: string): Promise<BaseStatus> {
    const d = await dirsOf(real)
    const stamp = await stampOf(d)
    const gen = generations.get(real) ?? 0
    const hit = statusCache.get(real)
    if (hit && hit.stamp === stamp && hit.gen === gen && now() - hit.at < ttl) return hit.value
    const value = await computeStatus(real, d)
    statusCache.set(real, { stamp, gen, at: now(), value })
    return value
  }

  function withPr(s: BaseStatus): ScmCheckout {
    return { ...s, pr: s.branch && deps.prFor ? deps.prFor(s.path, s.branch) : null }
  }

  function missingCheckout(l: Listed): ScmCheckout {
    return {
      id: checkoutIdOf(l.path),
      path: l.path,
      repoRoot: l.repoRoot ?? l.path,
      name: path.basename(l.path),
      isWorktree: l.isWorktree ?? false,
      branch: null,
      head: '',
      baseRef: null,
      ahead: 0,
      behind: 0,
      counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
      pr: null,
      missing: true
    }
  }

  const realOrNull = (p: string) => fs.promises.realpath(p).catch(() => null)

  /** `git worktree list --porcelain -z`: the main checkout first, then linked worktrees. */
  async function worktreesOf(repo: string): Promise<Array<{ path: string; prunable: boolean; bare: boolean }>> {
    const out = await git(repo, ['worktree', 'list', '--porcelain', '-z'])
    const res: Array<{ path: string; prunable: boolean; bare: boolean }> = []
    let cur: { path: string; prunable: boolean; bare: boolean } | null = null
    for (const t of out.split('\0')) {
      if (t.startsWith('worktree ')) {
        cur = { path: t.slice('worktree '.length), prunable: false, bare: false }
        res.push(cur)
      } else if (cur && t.startsWith('prunable')) cur.prunable = true
      else if (cur && t === 'bare') cur.bare = true
    }
    return res
  }

  async function listScope(scope: ScmScope): Promise<Listed[] | undefined> {
    const sep = scope.indexOf(':')
    const kind = scope.slice(0, sep)
    const key = scope.slice(sep + 1)
    const out: Listed[] = []
    const seen = new Set<string>()
    const add = (l: Listed) => {
      if (seen.has(l.path)) return
      seen.add(l.path)
      out.push(l)
    }
    if (kind === 'thread') {
      const repos = await deps.threadRepos(key)
      if (!repos) return undefined
      for (const p of repos) {
        const real = await realOrNull(p)
        if (!real) {
          add({ path: path.resolve(p), missing: true })
          continue
        }
        const d = await dirsOf(real).catch(() => null)
        if (!d) continue
        add({ path: d.toplevel, missing: false, repoRoot: d.repoRoot, isWorktree: d.isWorktree })
      }
      return out
    }
    const projects = deps.orgProjects(key)
    if (!projects) return undefined
    for (const p of projects) {
      const real = await realOrNull(p)
      if (!real) continue // a project folder gone from disk is the org's business, not a checkout
      const d = await dirsOf(real).catch(() => null)
      if (!d) continue // not a git repo
      if (seen.has(d.repoRoot)) continue
      const wts = await worktreesOf(d.repoRoot).catch(() => [{ path: d.repoRoot, prunable: false, bare: false }])
      for (const w of wts) {
        if (w.bare) continue
        const isMain = path.resolve(w.path) === d.repoRoot || w === wts[0]
        const wreal = w.prunable ? null : await realOrNull(w.path)
        if (!wreal) add({ path: path.resolve(w.path), missing: true, repoRoot: d.repoRoot, isWorktree: !isMain })
        else add({ path: wreal, missing: false, repoRoot: d.repoRoot, isWorktree: !isMain })
      }
    }
    return out
  }

  interface Resolved {
    id: string
    path: string
    dirs: GitDirs
  }

  async function resolveCheckout(id: string): Promise<Resolved> {
    const unknown = () => new ScmError(`unknown checkout: ${id}`, 404)
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) throw unknown()
    const p = Buffer.from(id, 'base64url').toString('utf8')
    if (!path.isAbsolute(p) || p.includes('\0') || checkoutIdOf(p) !== id) throw unknown()
    const real = await realOrNull(p)
    if (!real || real !== p) throw unknown()
    if (!issued.has(real)) {
      const roots = await Promise.all(
        deps
          .roots()
          .filter((r) => r && path.isAbsolute(r))
          .map((r) => realpathNearest(r))
      )
      if (!roots.some((r) => isWithin(r, real))) throw unknown()
    }
    const d = await dirsOf(real).catch(() => null)
    if (!d || d.toplevel !== real) throw unknown()
    return { id, path: real, dirs: d }
  }

  async function countLines(file: string): Promise<{ lines: number; binary: boolean }> {
    const st = await fs.promises.lstat(file).catch(() => null)
    if (!st) return { lines: 0, binary: false }
    if (st.isSymbolicLink()) return { lines: 1, binary: false }
    if (!st.isFile() || st.size > COUNT_LINES_MAX_BYTES) return { lines: 0, binary: false }
    const buf = await fs.promises.readFile(file)
    if (buf.subarray(0, 8000).includes(0)) return { lines: 0, binary: true }
    if (!buf.length) return { lines: 0, binary: false }
    let n = 0
    for (const b of buf) if (b === 10) n++
    if (buf[buf.length - 1] !== 10) n++
    return { lines: n, binary: false }
  }

  const statOf = (list: NumstatEntry[]) => new Map(list.map((e) => [e.path, e]))

  function withStats(c: ScmChange, n: NumstatEntry | undefined): ScmChange {
    if (!n) return c
    return { ...c, additions: n.additions, deletions: n.deletions, ...(n.binary ? { binary: true as const } : {}) }
  }

  async function uncommitted(r: Resolved): Promise<{ changes: ScmChange[]; head?: string; entries: StatusEntry[] }> {
    const st = await porcelain(r.path, true)
    const head = st.oid ?? (await emptyTree(r.path, r.dirs))
    const [cached, unstaged] = await Promise.all([
      git(r.path, ['diff', ...DIFF_OPTS, '--cached', '-M', '--numstat', '-z', '--end-of-options', head]),
      git(r.path, ['diff', ...DIFF_OPTS, '--numstat', '-z'])
    ])
    const staged = statOf(parseNumstatZ(cached))
    const work = statOf(parseNumstatZ(unstaged))
    const changes: ScmChange[] = []
    for (const e of st.entries) {
      if (e.kind === 'untracked') {
        const { lines, binary } = await countLines(path.join(r.path, e.path))
        changes.push({
          path: e.path,
          status: 'untracked',
          staged: false,
          additions: lines,
          deletions: 0,
          ...(binary ? { binary: true as const } : {})
        })
        continue
      }
      if (e.kind === 'unmerged') {
        changes.push(
          withStats({ path: e.path, status: 'conflicted', staged: false, additions: 0, deletions: 0 }, work.get(e.path))
        )
        continue
      }
      const [x, y] = e.xy
      if (x !== '.') {
        const status = statusOfLetter(x)
        changes.push(
          withStats(
            {
              path: e.path,
              ...(status === 'renamed' && e.origPath ? { oldPath: e.origPath } : {}),
              status,
              staged: true,
              additions: 0,
              deletions: 0
            },
            staged.get(e.path)
          )
        )
      }
      if (y !== '.') {
        const status = y === 'R' ? 'modified' : statusOfLetter(y)
        changes.push(withStats({ path: e.path, status, staged: false, additions: 0, deletions: 0 }, work.get(e.path)))
      }
    }
    return { changes, head: st.oid, entries: st.entries }
  }

  async function range(r: Resolved, from: string, to: string): Promise<ScmChange[]> {
    const [names, nums] = await Promise.all([
      git(r.path, ['diff', ...DIFF_OPTS, '-M', '--name-status', '-z', '--end-of-options', from, to]),
      git(r.path, ['diff', ...DIFF_OPTS, '-M', '--numstat', '-z', '--end-of-options', from, to])
    ])
    const stats = statOf(parseNumstatZ(nums))
    return parseNameStatusZ(names).map((n) =>
      withStats(
        { path: n.path, ...(n.oldPath ? { oldPath: n.oldPath } : {}), status: n.status, additions: 0, deletions: 0 },
        stats.get(n.path)
      )
    )
  }

  async function mergeBaseOf(r: Resolved): Promise<string> {
    const s = await baseStatus(r.path)
    if (!s.head) throw new ScmError('the checkout has no commits', 400)
    if (!s.baseRef) throw new ScmError('the checkout has no base ref (no upstream, no origin/HEAD)', 400)
    try {
      return trim(await git(r.path, ['merge-base', '--end-of-options', 'HEAD', s.baseRef]))
    } catch {
      throw new ScmError(`HEAD and ${s.baseRef} share no history`, 400)
    }
  }

  async function commitOf(r: Resolved, sha: string): Promise<{ sha: string; parent: string }> {
    let full: string
    try {
      full = trim(await git(r.path, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{commit}`]))
    } catch {
      throw new ScmError(`unknown commit: ${sha}`, 404)
    }
    const parent = await git(r.path, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${full}^1`]).then(
      trim,
      () => emptyTree(r.path, r.dirs)
    )
    return { sha: full, parent }
  }

  async function changesOf(
    r: Resolved,
    against: ScmAgainst
  ): Promise<{ changes: ScmChange[]; base?: string; from: string; to?: string }> {
    if (against === 'uncommitted') {
      const u = await uncommitted(r)
      return { changes: u.changes, from: u.head ?? (await emptyTree(r.path, r.dirs)) }
    }
    if (against === 'base') {
      const mb = await mergeBaseOf(r)
      return { changes: await range(r, mb, 'HEAD'), base: mb, from: mb, to: 'HEAD' }
    }
    const { sha, parent } = await commitOf(r, against.slice('commit:'.length))
    return { changes: await range(r, parent, sha), base: parent, from: parent, to: sha }
  }

  return {
    async status(scopeRaw) {
      if (!isScmScope(scopeRaw)) throw new ScmError('scope must be thread:<id> or org:<id>', 400)
      const scope = scopeRaw
      const listed = await listScope(scope)
      if (!listed) throw new ScmError(`unknown scope: ${scope}`, 404)
      const checkouts = await Promise.all(
        listed.map(async (l): Promise<ScmCheckout | null> => {
          issued.add(l.path)
          if (l.missing) return missingCheckout(l)
          try {
            return withPr(await baseStatus(l.path))
          } catch (err) {
            if (!fs.existsSync(l.path)) return missingCheckout(l)
            console.warn(`[scm] status of ${l.path} failed: ${(err as Error).message}`)
            return null
          }
        })
      )
      return {
        scope,
        checkouts: checkouts.filter((c): c is ScmCheckout => c !== null),
        generatedAt: new Date(now()).toISOString()
      }
    },

    async changes(checkoutId, againstRaw) {
      const against = parseAgainst(againstRaw)
      const r = await resolveCheckout(checkoutId)
      const { changes, base } = await changesOf(r, against)
      return { checkout: r.id, against, ...(base ? { base } : {}), changes }
    },

    async diff(checkoutId, againstRaw, fileRaw) {
      const against = parseAgainst(againstRaw)
      const file = validateFile(fileRaw)
      const r = await resolveCheckout(checkoutId)
      // A symlinked directory on the way would lead the path out of the checkout.
      if (!isWithin(r.path, await realpathNearest(path.join(r.path, path.dirname(file))))) {
        throw new ScmError(`invalid file: ${JSON.stringify(file)} leaves the checkout`, 400)
      }
      const { changes, from, to } = await changesOf(r, against)
      const hits = changes.filter((c) => c.path === file || c.oldPath === file)
      const res: ScmFileDiff = { checkout: r.id, against, file, hunks: [] }
      if (!hits.length) return res
      const entry = hits[0]
      res.file = entry.path
      if (entry.oldPath) res.oldPath = entry.oldPath
      let text: string
      if (entry.status === 'untracked') {
        text = await git(r.path, ['diff', ...DIFF_OPTS, '--no-index', '--', '/dev/null', entry.path], {
          okExitCodes: [1]
        })
      } else {
        const paths = entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]
        const revs = to ? [from, to] : [from]
        text = await git(r.path, [
          '--literal-pathspecs',
          'diff',
          ...DIFF_OPTS,
          '-M',
          '--end-of-options',
          ...revs,
          '--',
          ...paths
        ])
      }
      const parsed = parseFileDiff(text)
      if (parsed.binary || hits.some((h) => h.binary)) res.binary = true
      res.hunks = parsed.hunks
      return res
    },

    async watchTargets(scope) {
      const listed = await listScope(scope)
      if (!listed) return undefined
      const out: ScmWatchTarget[] = []
      for (const l of listed) {
        issued.add(l.path)
        if (l.missing) continue
        const d = await dirsOf(l.path).catch(() => null)
        if (d) out.push({ id: checkoutIdOf(l.path), path: l.path, gitDir: d.gitDir, commonDir: d.commonDir })
      }
      return out
    },

    invalidate(checkoutPath) {
      generations.set(checkoutPath, (generations.get(checkoutPath) ?? 0) + 1)
    }
  }
}
