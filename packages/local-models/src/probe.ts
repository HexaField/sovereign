// What a llama-server on this machine says about itself.

export interface ServerProbe {
  healthy: boolean
  /** The first id of /v1/models. */
  modelName?: string
  /** The model file it loaded (/props). */
  modelPath?: string
  /** A slot is working on a request (/slots; undefined when the server hides it). */
  busy?: boolean
}

export async function probeServer(port: number, fetchImpl: typeof fetch = fetch): Promise<ServerProbe> {
  const get = async <T>(url: string): Promise<T | undefined> => {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}${url}`, { signal: AbortSignal.timeout(2000) })
      return res.ok ? ((await res.json()) as T) : undefined
    } catch {
      return undefined
    }
  }
  if (!(await get('/health'))) return { healthy: false }
  const [models, props, slots] = await Promise.all([
    get<{ data?: Array<{ id?: string }> }>('/v1/models'),
    get<{ model_path?: string }>('/props'),
    get<Array<{ is_processing?: boolean }>>('/slots')
  ])
  return {
    healthy: true,
    modelName: models?.data?.[0]?.id,
    modelPath: props?.model_path,
    busy: Array.isArray(slots) ? slots.some((s) => s.is_processing) : undefined
  }
}
