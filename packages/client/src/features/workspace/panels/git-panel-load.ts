// What the Git tab still asks the old routes for: the org's project list (to map a checkout to a project), repo
// detection, and the actions and lists the `scm` routes do not serve yet (stage, unstage, commit, push, pull,
// checkout, branches, log). They take `orgId` + `projectId`, so only a checkout that is an org project's main
// checkout gets them; a worktree's detail is read-only until the scm routes grow actions.

import { apiFetch } from '../../../lib/api.js'
import type { ScmCheckout } from '../../scm/types.js'

export interface Project {
  id: string
  name: string
  repoPath: string
  defaultBranch?: string
}

export interface CommitInfo {
  hash: string
  shortHash: string
  message: string
  author: string
  date: string
  refs?: string
}

export type GitAction = 'stage' | 'unstage' | 'commit' | 'push' | 'pull' | 'checkout'

const trimSlash = (p: string) => p.replace(/\/+$/, '')

/** The org project whose repo is this checkout (a main checkout only: worktrees have no project). */
export function projectForCheckout(projects: Project[], c: Pick<ScmCheckout, 'path' | 'isWorktree'>): Project | null {
  if (c.isWorktree) return null
  const path = trimSlash(c.path)
  return projects.find((p) => trimSlash(p.repoPath) === path) ?? null
}

/** The checkout of an org project (the workspace store names the active project by id). */
export function checkoutForProject(checkouts: ScmCheckout[], project: Project | undefined): ScmCheckout | null {
  if (!project) return null
  const path = trimSlash(project.repoPath)
  return checkouts.find((c) => !c.isWorktree && trimSlash(c.path) === path) ?? null
}

export async function fetchProjects(orgId: string): Promise<Project[]> {
  const res = await apiFetch(`api/orgs/${encodeURIComponent(orgId)}/projects`)
  if (!res.ok) throw new Error('Failed to load projects')
  return (await res.json()) as Project[]
}

export async function detectProjects(orgId: string): Promise<void> {
  const res = await apiFetch(`api/orgs/${encodeURIComponent(orgId)}/detect-projects`, { method: 'POST' })
  if (!res.ok) throw new Error('Detection failed')
}

export function gitQuery(orgId: string, projectId: string, extra: Record<string, string> = {}): string {
  return new URLSearchParams({ orgId, projectId, ...extra }).toString()
}

export async function postGit(
  action: GitAction,
  orgId: string,
  projectId: string,
  body: Record<string, unknown> = {}
): Promise<unknown> {
  const res = await apiFetch(`api/git/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orgId, projectId, ...body })
  })
  if (!res.ok) {
    const err = (await res.json().catch(() => ({ error: 'Request failed' }))) as { error?: string }
    throw new Error(err.error || 'Request failed')
  }
  return res.json()
}

export async function fetchBranches(orgId: string, projectId: string): Promise<string[]> {
  const res = await apiFetch(`api/git/branches?${gitQuery(orgId, projectId)}`)
  return res.ok ? ((await res.json()) as string[]) : []
}

export async function fetchCommits(orgId: string, projectId: string, limit = 20): Promise<CommitInfo[]> {
  const res = await apiFetch(`api/git/log?${gitQuery(orgId, projectId, { limit: String(limit) })}`)
  return res.ok ? ((await res.json()) as CommitInfo[]) : []
}
