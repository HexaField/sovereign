// Shared API base — honours the Vite base path so fetches work when the
// client is served under a sub-path.

export const BASE = typeof import.meta !== 'undefined' ? (import.meta as any).env?.BASE_URL || '/' : '/'

/** fetch() against an app API path (`/api/...` or `api/...`), prefixed with BASE. */
export function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${BASE}${path.replace(/^\/+/, '')}`, init)
}
