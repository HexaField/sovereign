// The three `scm` reads, over apiFetch. A failure throws `ScmHttpError` with the server's `{ error }` text.

import { apiFetch } from '../../lib/api.js'
import type { ScmAgainst, ScmChanges, ScmFileDiff, ScmScope, ScmStatus } from './types.js'

export class ScmHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
    this.name = 'ScmHttpError'
  }
}

export interface ScmApi {
  status(scope: ScmScope, signal?: AbortSignal): Promise<ScmStatus>
  changes(checkout: string, against: ScmAgainst, signal?: AbortSignal): Promise<ScmChanges>
  fileDiff(checkout: string, against: ScmAgainst, file: string, signal?: AbortSignal): Promise<ScmFileDiff>
}

export type FetchLike = (path: string, init?: RequestInit) => Promise<Response>

export function statusPath(scope: ScmScope): string {
  return `api/scm/status?${new URLSearchParams({ scope })}`
}

export function changesPath(checkout: string, against: ScmAgainst): string {
  return `api/scm/${encodeURIComponent(checkout)}/changes?${new URLSearchParams({ against })}`
}

export function fileDiffPath(checkout: string, against: ScmAgainst, file: string): string {
  return `api/scm/${encodeURIComponent(checkout)}/diff?${new URLSearchParams({ against, file })}`
}

async function readJson<T>(fetchFn: FetchLike, path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetchFn(path, signal ? { signal } : undefined)
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new ScmHttpError(res.status, body?.error || `Request failed (${res.status})`)
  }
  return (await res.json()) as T
}

export function createScmApi(fetchFn: FetchLike = apiFetch): ScmApi {
  return {
    status: (scope, signal) => readJson<ScmStatus>(fetchFn, statusPath(scope), signal),
    changes: (checkout, against, signal) => readJson<ScmChanges>(fetchFn, changesPath(checkout, against), signal),
    fileDiff: (checkout, against, file, signal) =>
      readJson<ScmFileDiff>(fetchFn, fileDiffPath(checkout, against, file), signal)
  }
}
