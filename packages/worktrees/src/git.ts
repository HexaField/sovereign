import { runGit, GIT_NETWORK_TIMEOUT_MS } from '@sovereign/primitives'

// Worktree upkeep is not interactive: it queues in the shared limiter's background lane.
const git = async (cwd: string, args: string[], timeoutMs?: number): Promise<string> => {
  const stdout = await runGit(cwd, args, { lane: 'background', timeoutMs })
  return stdout.trim()
}

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return true
  }
  return false
}

/**
 * Refuses a ref git would read as an option (leading `-`) or one with control
 * characters. Callers put refs after `--end-of-options` as well.
 */
export function assertRef(value: string, what = 'ref'): string {
  if (typeof value !== 'string' || !value || value.startsWith('-') || hasControlChar(value)) {
    throw new Error(`invalid ${what}: ${JSON.stringify(value)}`)
  }
  return value
}

export interface GitWorktreeEntry {
  worktree: string
  head: string
  branch?: string
  bare?: boolean
  detached?: boolean
}

export async function worktreeAdd(
  repoPath: string,
  worktreePath: string,
  branch: string,
  baseBranch?: string
): Promise<void> {
  const args = ['worktree', 'add', '-b', assertRef(branch, 'branch'), '--end-of-options', worktreePath]
  if (baseBranch) args.push(assertRef(baseBranch, 'base branch'))
  // A checkout of a large tree can take longer than a local query.
  await git(repoPath, args, GIT_NETWORK_TIMEOUT_MS)
}

/** Checks `ref` out, detached (no branch), into a new worktree at `worktreePath`. */
export async function worktreeAddDetached(repoPath: string, worktreePath: string, ref: string): Promise<void> {
  await git(
    repoPath,
    ['worktree', 'add', '--detach', '--end-of-options', worktreePath, assertRef(ref)],
    GIT_NETWORK_TIMEOUT_MS
  )
}

export async function worktreeRemove(repoPath: string, worktreePath: string): Promise<void> {
  await git(repoPath, ['worktree', 'remove', '--force', '--end-of-options', worktreePath])
}

export async function worktreeList(repoPath: string): Promise<GitWorktreeEntry[]> {
  const output = await git(repoPath, ['worktree', 'list', '--porcelain'])
  if (!output) return []
  const entries: GitWorktreeEntry[] = []
  let current: Partial<GitWorktreeEntry> = {}
  for (const line of output.split('\n')) {
    if (line === '') {
      if (current.worktree) entries.push(current as GitWorktreeEntry)
      current = {}
    } else if (line.startsWith('worktree ')) {
      current.worktree = line.slice('worktree '.length)
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length)
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length)
    } else if (line === 'bare') {
      current.bare = true
    } else if (line === 'detached') {
      current.detached = true
    }
  }
  if (current.worktree) entries.push(current as GitWorktreeEntry)
  return entries
}

export async function isBranchMerged(repoPath: string, branch: string, target: string): Promise<boolean> {
  const output = await git(repoPath, ['branch', '--merged', assertRef(target, 'target branch')])
  const branches = output.split('\n').map((b) => b.replace(/^[*+]?\s*/, ''))
  return branches.includes(branch)
}

export async function deleteBranch(repoPath: string, branch: string): Promise<void> {
  await git(repoPath, ['branch', '-d', '--end-of-options', assertRef(branch, 'branch')])
}

export async function getLastCommitDate(worktreePath: string): Promise<string | undefined> {
  try {
    const output = await git(worktreePath, ['log', '-1', '--format=%aI'])
    return output || undefined
  } catch {
    return undefined
  }
}
