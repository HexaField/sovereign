// The model a local server actually runs. `localModels` swaps what a server on
// this machine serves, so for those servers the names in
// `localLlm.endpoints[].models` are read from the server instead of trusted.
// Other endpoints keep their configured list, and so does a server that does
// not answer.

const CACHE_MS = 60_000
const TIMEOUT_MS = 2000

export interface Served {
  models: string[]
  /** The context the server was started with. */
  contextWindow?: number
}

/** The parts of a `localLlm.endpoints` entry this reads and writes; the raw config may omit `models`. */
export interface ServedEndpoint {
  baseUrl: string
  models?: string[]
  aliases?: string[]
  defaultModel?: string
  overrides?: { contextWindow?: number }
}

export interface ServedModels {
  /** Ask the managed servers among `endpoints` whose answer is older than the cache window. Never rejects. */
  refresh(endpoints: ServedEndpoint[]): Promise<void>
  /** Forget when the servers were asked, after one of them changed. */
  invalidate(): void
  /** The endpoints with the lists the servers answered with. */
  overlay<E extends ServedEndpoint>(endpoints: E[]): E[]
}

/** The server root: `baseUrl` is written with or without `/v1`. */
const rootOf = (baseUrl: string): string => baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')

/** Whether `baseUrl` is on this machine and on one of `ports`. */
export function onLocalPort(baseUrl: string, ports: number[]): boolean {
  try {
    const url = new URL(baseUrl)
    return ['127.0.0.1', 'localhost', '[::1]', '0.0.0.0'].includes(url.hostname) && ports.includes(Number(url.port))
  } catch {
    return false
  }
}

/**
 * `ep` as the server's answer has it. A server that lists any configured name
 * keeps the configured names. Otherwise the endpoint takes the served names; the
 * configured ones stay as `aliases`, so a thread that stored one still reaches
 * this server. A configured context window never exceeds the server's.
 */
export function withServed<E extends ServedEndpoint>(ep: E, served: Served | undefined): E {
  if (!served?.models.length) return ep
  const configured = ep.models ?? []
  const matches = configured.some((m) => served.models.includes(m))
  const models = matches ? configured : served.models
  const window = served.contextWindow
  return {
    ...ep,
    models,
    ...(matches ? {} : { aliases: configured }),
    defaultModel: ep.defaultModel && models.includes(ep.defaultModel) ? ep.defaultModel : models[0],
    ...(window && (ep.overrides?.contextWindow ?? 0) > window
      ? { overrides: { ...ep.overrides, contextWindow: window } }
      : {})
  }
}

export function createServedModels(deps: {
  /** Whether Sovereign manages the server at this URL. */
  managed: (baseUrl: string) => boolean
  fetch?: typeof fetch
  now?: () => number
}): ServedModels {
  const now = deps.now ?? Date.now
  const cache = new Map<string, { at: number; served?: Served; pending?: Promise<void> }>()

  const get = async <T>(url: string): Promise<T | undefined> => {
    try {
      const res = await (deps.fetch ?? fetch)(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      return res.ok ? ((await res.json()) as T) : undefined
    } catch {
      return undefined
    }
  }

  async function ask(root: string): Promise<Served | undefined> {
    const [list, props] = await Promise.all([
      get<{ data?: Array<{ id?: unknown }> }>(`${root}/v1/models`),
      get<{ default_generation_settings?: { n_ctx?: unknown } }>(`${root}/props`)
    ])
    const models = (list?.data ?? []).flatMap((m) => (typeof m?.id === 'string' && m.id ? [m.id] : []))
    const n = props?.default_generation_settings?.n_ctx
    return models.length ? { models, contextWindow: typeof n === 'number' && n > 0 ? n : undefined } : undefined
  }

  return {
    async refresh(endpoints) {
      await Promise.all(
        endpoints
          .filter((ep) => deps.managed(ep.baseUrl))
          .map((ep) => {
            const root = rootOf(ep.baseUrl)
            const had = cache.get(root)
            if (had && (had.pending || now() - had.at < CACHE_MS)) return had.pending
            const entry: { at: number; served?: Served; pending?: Promise<void> } = { at: now(), served: had?.served }
            cache.set(root, entry)
            entry.pending = ask(root).then((served) => {
              entry.served = served
              entry.pending = undefined
            })
            return entry.pending
          })
      )
    },
    invalidate() {
      for (const [root, entry] of cache) cache.set(root, { at: -CACHE_MS, served: entry.served })
    },
    overlay: (endpoints) =>
      endpoints.map((ep) => (deps.managed(ep.baseUrl) ? withServed(ep, cache.get(rootOf(ep.baseUrl))?.served) : ep))
  }
}
