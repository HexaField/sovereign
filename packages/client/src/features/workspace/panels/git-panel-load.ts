// What the Git panel asks the server for, kept apart from the component so it can be tested.

export interface GitStatusData {
  branch: string
  ahead: number
  behind: number
  staged: { path: string; status: string }[]
  unstaged: { path: string; status: string }[]
  untracked: string[]
  /** Files with merge conflicts (`git status` `u` entries). */
  conflicted?: string[]
}

/** The status route answers 404 for a project whose repo is gone from disk: the panel stops polling it. */
export const GONE_STATUS = 404

export type DiffKind = 'staged' | 'unstaged' | 'untracked'

/** The diff of one file: the index against HEAD when staged, the whole file when untracked. */
export function gitDiffUrl(orgId: string, projectId: string, path: string, kind: DiffKind): string {
  const q = new URLSearchParams({ orgId, projectId, path })
  if (kind === 'staged') q.set('staged', '1')
  if (kind === 'untracked') q.set('untracked', '1')
  return `/api/git/diff?${q}`
}

/** The projects whose status the overview polls: every one not known to be gone. */
export function pollTargets<P extends { id: string }>(projects: P[], gone: ReadonlySet<string>): P[] {
  return projects.filter((p) => !gone.has(p.id))
}

const toFile = (f: unknown) =>
  typeof f === 'string'
    ? { path: f, status: 'modified' }
    : { path: (f as Record<string, string>).path, status: (f as Record<string, string>).status ?? 'modified' }

const toPath = (f: unknown) => (typeof f === 'string' ? f : (f as Record<string, string>).path)

export function parseStatus(data: Record<string, unknown>): GitStatusData {
  return {
    branch: (data.branch as string) ?? 'unknown',
    ahead: (data.ahead as number) ?? 0,
    behind: (data.behind as number) ?? 0,
    staged: ((data.staged as unknown[]) ?? []).map(toFile),
    unstaged: (((data.modified ?? data.unstaged) as unknown[]) ?? []).map(toFile),
    untracked: ((data.untracked as unknown[]) ?? []).map(toPath),
    conflicted: ((data.conflicted as unknown[]) ?? []).map(toPath)
  }
}
