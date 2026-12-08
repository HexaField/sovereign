// The models of an OpenAI-compatible endpoint (`GET <baseUrl>/models`), for the
// route catalogue. Answers are cached, failures too: an endpoint that does not
// answer has no models, which the picker says, and it is asked again later.

import type { ModelEndpoint } from '@sovereign/config'

const CACHE_MS = 60_000
const TIMEOUT_MS = 2000

export interface EndpointModels {
  /** Ask each of these endpoints whose answer is older than the cache window. Never rejects. */
  refresh(endpoints: Record<string, ModelEndpoint>): Promise<void>
  /** Forget when the endpoints were asked, so the next refresh asks again. */
  invalidate(): void
  /** The last answers: endpoint name → model ids. */
  known(): Record<string, string[]>
}

export function createEndpointModels(deps: {
  secret?: (name: string) => string | undefined
  fetch?: typeof fetch
  now?: () => number
}): EndpointModels {
  const now = deps.now ?? Date.now
  const cache = new Map<string, { url: string; at: number; models: string[]; pending?: Promise<void> }>()

  async function list(url: string, ep: ModelEndpoint): Promise<string[]> {
    const key = ep.apiKeySecret ? deps.secret?.(ep.apiKeySecret) : undefined
    if (ep.apiKeySecret && !key) return []
    try {
      const res = await (deps.fetch ?? fetch)(url, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      if (!res.ok) return []
      const body = (await res.json()) as { data?: Array<{ id?: unknown }> }
      return (body.data ?? []).flatMap((m) => (typeof m?.id === 'string' && m.id ? [m.id] : []))
    } catch {
      return []
    }
  }

  return {
    async refresh(endpoints) {
      for (const name of cache.keys()) if (!endpoints[name]) cache.delete(name)
      await Promise.all(
        Object.entries(endpoints)
          .filter(([, ep]) => ep.api === 'openai')
          .map(([name, ep]) => {
            const url = `${ep.baseUrl.replace(/\/+$/, '')}/models`
            const had = cache.get(name)
            if (had?.url === url && (had.pending || now() - had.at < CACHE_MS)) return had.pending
            const entry = { url, at: now(), models: had?.url === url ? had.models : [] } as NonNullable<typeof had>
            cache.set(name, entry)
            entry.pending = list(url, ep).then((models) => {
              entry.models = models
              entry.at = now()
              entry.pending = undefined
            })
            return entry.pending
          })
      )
    },
    invalidate() {
      for (const [name, entry] of cache) cache.set(name, { url: entry.url, at: -CACHE_MS, models: entry.models })
    },
    known: () => Object.fromEntries([...cache].map(([name, e]) => [name, e.models]))
  }
}
