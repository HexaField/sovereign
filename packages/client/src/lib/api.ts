// Shared API base — honours the Vite base path so fetches work when the
// client is served under a sub-path. Every call to the Sovereign API goes through apiFetch.

export const BASE = typeof import.meta !== 'undefined' ? (import.meta as any).env?.BASE_URL || '/' : '/'

/** fetch() against an app API path (`/api/...` or `api/...`), prefixed with BASE. */
export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  const url = `${BASE}${path.replace(/^\/+/, '')}`
  return init ? fetch(url, init) : fetch(url)
}
