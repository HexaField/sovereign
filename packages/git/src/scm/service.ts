// The repo model behind /api/scm: a scope's checkouts with their status, a
// checkout's changes against a base, and one file's diff split into hunks.
// Every git call goes through the shared git runner (interactive lane), with
// `--end-of-options` before revisions and `--literal-pathspecs` for paths.

import fs from 'node:fs'
import path from 'node:path'
import { isWithin, realpathNearest } from '@sovereign/files'
import { runGit, type RunGitOptions } from '@sovereign/primitives'
import { LOG_FORMAT, parseLog, parseRefs, parseWorktreeList, REF_FORMAT, type ListedWorktree } from './graph.js'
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
  type ScmBranchReview,
  type ScmBranchSpec,
  type ScmChange,
  type ScmChanges,
  type ScmCheckout,
  type ScmFileDiff,
  type ScmGraph,
  type ScmGraphCommit,
  type ScmPr,
  type ScmRepoReview,
  type ScmWorktree,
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
  /**
   * The repo's main checkout and the worktrees that hold one of the branches (uncommitted file counts; no other
   * worktree is listed or status-checked) and, for each branch asked about, where it is: tip, merge base with
   * its base, ahead/behind, the worktree that has it. Issues the repo's checkouts, so /changes and /diff take them.
   * Undefined: `repoPath` is not a git work tree.
   */
  review(repoPath: string, branches: ScmBranchSpec[]): Promise<ScmRepoReview | undefined>
  /**
   * The commits from each branch tip back to its merge base, topologically ordered, newest first, at most `limit`
   * (default 300), each with the branches pointing at it.
   */
  graph(checkoutId: string, branches: unknown, limit?: number): Promise<ScmGraph>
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

/** The most commits a graph answers with. */
const GRAPH_COMMITS_MAX = 300

/** Bounds of the commit-keyed caches: (tip, base) answers of a review, and parsed `git log` outputs of a graph. */
const PAIR_CACHE_MAX = 4000
const LOG_CACHE_MAX = 48

/**
 * At most this many branches in one graph: a thread's PRs fit (one has ~100), and the argv stays small (each branch
 * adds two 41-byte revisions to `git log`, 200 branches is about 17 kB of a 2 MB limit). The commit cap bounds the
 * output.
 */
export const GRAPH_BRANCHES_MAX = 200

/** `head:base` (repeatable) or `{head, base}` objects: the branches a graph follows. A ref name holds no ':'. */
export function parseBranchSpecs(value: unknown): ScmBranchSpec[] {
  const list = Array.isArray(value) ? value : value === undefined ? [] : [value]
  if (!list.length) throw new ScmError('branch is required (head:base, repeated for each branch)', 400)
  if (list.length > GRAPH_BRANCHES_MAX) throw new ScmError(`at most ${GRAPH_BRANCHES_MAX} branches`, 400)
  return list.map((v) => {
    const [head, base, ...more] = typeof v === 'string' ? v.split(':') : []
    if (!head || !base || more.length || head.includes('\0') || base.includes('\0')) {
      throw new ScmError(`invalid branch: ${JSON.stringify(v)} (head:base)`, 400)
    }
    return { head, base }
  })
}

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
  /**
   * Answers that are pure functions of immutable commits, so they never go stale and need no invalidation: keyed by
   * commit shas, the in-flight promise is shared and a failure is dropped. Oldest entries go first past the bound.
   */
  const pairCache = new Map<string, Promise<{ mergeBase: string | null; ahead: number; behind: number }>>()
  const logCache = new Map<string, Promise<ScmGraphCommit[]>>()
  function memo<T>(cache: Map<string, Promise<T>>, key: string, max: number, compute: () => Promise<T>): Promise<T> {
    const hit = cache.get(key)
    if (hit) return hit
    const p = compute()
    cache.set(key, p)
    p.catch(() => {
      if (cache.get(key) === p) cache.delete(key)
    })
    while (cache.size > max) cache.delete(cache.keys().next().value as string)
    return p
  }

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
  async function worktreesOf(repo: string): Promise<ListedWorktree[]> {
    return parseWorktreeList(await git(repo, ['worktree', 'list', '--porcelain', '-z']))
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
      const wts = await worktreesOf(d.repoRoot).catch(() => [
        { path: d.repoRoot, head: '', branch: null, prunable: false, bare: false }
      ])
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

  /**
   * The commit of every local branch and origin branch, by ref name, in one git call. A review asks about dozens of
   * branches, and every git call waits in the shared four-slot limiter, so one call per ref made a read take seconds.
   */
  const branchRefs = (cwd: string): Promise<Map<string, string>> =>
    git(cwd, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes/origin']).then(
      (out) =>
        new Map(
          out
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const at = line.indexOf(' ')
              return [line.slice(at + 1), line.slice(0, at)] as const
            })
        ),
      () => new Map()
    )

  /**
   * A repo's worktrees that are on disk, main checkout first. Each is issued, so its id resolves. `only` (branch
   * names) keeps the main checkout and the linked worktrees that hold one of them: every other worktree costs git
   * calls (dirs, status) and the caller needs none of it. `withCounts` runs `git status` for the kept worktrees
   * that hold a branch of `only` (all kept ones when `only` is unset); the main checkout is otherwise left at 0.
   */
  async function worktreesOfRepo(
    repoRoot: string,
    withCounts: boolean,
    only?: ReadonlySet<string>
  ): Promise<ScmWorktree[]> {
    const listed = await worktreesOf(repoRoot).catch(() => [
      { path: repoRoot, head: '', branch: null, prunable: false, bare: false }
    ])
    const out: Array<ScmWorktree | null> = await Promise.all(
      listed.map(async (w, i): Promise<ScmWorktree | null> => {
        if (w.bare || w.prunable) return null
        const holds = !only || (w.branch !== null && only.has(w.branch))
        if (!holds && i !== 0) return null
        const real = await realOrNull(w.path)
        const d = real ? await dirsOf(real).catch(() => null) : null
        if (!d) return null
        issued.add(d.toplevel)
        const uncommitted =
          withCounts && holds ? ((await porcelain(d.toplevel, false).catch(() => null))?.entries.length ?? 0) : 0
        return {
          id: checkoutIdOf(d.toplevel),
          path: d.toplevel,
          isMain: i === 0,
          branch: w.branch,
          head: w.head,
          uncommitted
        }
      })
    )
    return out.filter((w): w is ScmWorktree => w !== null)
  }

  /** Where a branch is, against the branch it is compared with. */
  async function branchReview(
    cwd: string,
    spec: ScmBranchSpec,
    wts: ScmWorktree[],
    refs: Map<string, string>
  ): Promise<ScmBranchReview> {
    const local = refs.get(`refs/heads/${spec.head}`) ?? null
    const tip = local ?? refs.get(`refs/remotes/origin/${spec.head}`) ?? null
    const base = refs.get(`refs/remotes/origin/${spec.base}`) ?? refs.get(`refs/heads/${spec.base}`) ?? null
    const res: ScmBranchReview = {
      ...spec,
      tip,
      remoteOnly: tip !== null && local === null,
      mergeBase: null,
      ahead: 0,
      behind: 0,
      worktree: wts.find((w) => w.branch === spec.head)?.id ?? null
    }
    if (!tip || !base) return res
    // Keyed by the two commits, per repo: the same shas in a fork answer the same, but the object store may differ.
    const answer = await memo(pairCache, `${cwd}\0${tip}\0${base}`, PAIR_CACHE_MAX, async () => {
      const [mergeBase, counts] = await Promise.all([
        git(cwd, ['merge-base', '--end-of-options', tip, base]).then(trim, () => null),
        git(cwd, ['rev-list', '--left-right', '--count', '--end-of-options', `${base}...${tip}`]).then(trim, () => '')
      ])
      const [behind, ahead] = counts.split(/\s+/).map(Number)
      return { mergeBase, behind: behind || 0, ahead: ahead || 0 }
    })
    return Object.assign(res, answer)
  }

  return {
    async review(repoPath, branches) {
      const real = await realOrNull(repoPath)
      const d = real ? await dirsOf(real).catch(() => null) : null
      if (!d) return undefined
      const worktrees = await worktreesOfRepo(d.repoRoot, true, new Set(branches.map((b) => b.head)))
      if (!worktrees.length) return undefined
      const main = worktrees[0]
      return {
        checkout: main.id,
        path: main.path,
        worktrees,
        branches: await branchRefs(main.path).then((refs) =>
          Promise.all(branches.map((b) => branchReview(main.path, b, worktrees, refs)))
        )
      }
    },

    async graph(checkoutId, branchesRaw, limit = GRAPH_COMMITS_MAX) {
      const specs = parseBranchSpecs(branchesRaw)
      const r = await resolveCheckout(checkoutId)
      const wts = await worktreesOfRepo(r.dirs.repoRoot, false, new Set(specs.map((s) => s.head)))
      const known = await branchRefs(r.path)
      const states = await Promise.all(specs.map((s) => branchReview(r.path, s, wts, known)))
      const tips = [...new Set(states.flatMap((s) => (s.tip ? [s.tip] : [])))]
      if (!tips.length) return { checkout: r.id, commits: [], truncated: false }
      // Each merge base's parents are the stop: the merge base itself is the last row of its branch.
      const stops = [...new Set(states.flatMap((s) => (s.mergeBase ? [s.mergeBase] : [])))].map((s) => `^${s}^@`)
      // The log of a set of commits is immutable; only the ref pills below are read live.
      const [logged, refs] = await Promise.all([
        memo(logCache, [r.path, limit, ...tips, '|', ...stops].join('\0'), LOG_CACHE_MAX, async () =>
          parseLog(
            await git(r.path, [
              'log',
              '-z',
              '--topo-order',
              `--format=${LOG_FORMAT}`,
              '-n',
              String(limit + 1),
              '--end-of-options',
              ...tips,
              ...stops
            ])
          )
        ),
        git(r.path, ['for-each-ref', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes'])
      ])
      // Copies: the cached commits are shared, and refs are attached per read.
      const commits = logged.map((c) => ({ ...c }))
      const truncated = commits.length > limit
      if (truncated) commits.length = limit
      const refsBySha = parseRefs(refs, (b) => wts.find((w) => w.branch === b)?.id)
      for (const c of commits) c.refs = refsBySha.get(c.sha) ?? []
      return { checkout: r.id, commits, truncated }
    },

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
