// Background indexer of the user's notes into the local vector store
// (`<dataDir>/embeddings.db`, packages/embeddings). Policy (which files, how
// often) is config `embeddings.index`, read at every run.
//
// The first run follows start() by a delay, so boot is never held; runs never
// overlap; each file that fails (the embed server on :9092 is down, say) logs a
// warning and the next interval tries it again.

import path from 'node:path'
import { syncSources, VectorStore, type SyncResult, type SyncSource } from '@sovereign/embeddings'

export interface EmbeddingsIndexConfig {
  enabled: boolean
  intervalMinutes: number
  sources: SyncSource[]
}

export interface EmbeddingsIndexerOpts {
  /** Directory relative source roots resolve against (~/.sovereign). */
  configDir: string
  dbPath: string
  getConfig: () => EmbeddingsIndexConfig
  /** Embedding server base URL. Default: http://127.0.0.1:9092 */
  baseUrl?: string
  log: { warn: (msg: string) => void; info: (msg: string) => void }
  /** Delay before the first run. Default 60 s. */
  firstRunDelayMs?: number
  /** Replaces the real sync (tests). */
  sync?: (sources: SyncSource[]) => Promise<SyncResult>
}

export function createEmbeddingsIndexer(opts: EmbeddingsIndexerOpts) {
  let running = false

  const realSync = async (sources: SyncSource[]): Promise<SyncResult> => {
    const store = new VectorStore({ dbPath: opts.dbPath })
    try {
      return await syncSources(store, sources, { embed: { baseUrl: opts.baseUrl, retries: 0 } })
    } finally {
      store.close()
    }
  }

  /** One run. Resolves null when disabled or when a run is already going; never rejects. */
  async function runOnce(): Promise<SyncResult | null> {
    const cfg = opts.getConfig()
    if (!cfg.enabled || running) return null
    running = true
    try {
      const sources = cfg.sources.map((s) => ({ ...s, root: path.resolve(opts.configDir, s.root) }))
      const result = await (opts.sync ?? realSync)(sources)
      if (result.indexed || result.removed) {
        opts.log.info(
          `[embeddings] indexed ${result.indexed} files, removed ${result.removed}, unchanged ${result.skipped}`
        )
      }
      for (const f of result.failed) {
        opts.log.warn(`[embeddings] failed to index ${f.file} (${f.collection}): ${f.error}`)
      }
      if (result.failed.length) {
        opts.log.warn(`[embeddings] index run had ${result.failed.length} failed files, retrying next interval`)
      }
      return result
    } catch (err) {
      opts.log.warn(`[embeddings] index run failed, retrying next interval: ${(err as Error)?.message ?? err}`)
      return null
    } finally {
      running = false
    }
  }

  /** Schedule runs; the returned function stops them. */
  function start(): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const schedule = (ms: number) => {
      timer = setTimeout(async () => {
        await runOnce()
        if (!stopped) schedule(Math.max(opts.getConfig().intervalMinutes, 1) * 60_000)
      }, ms)
      timer.unref?.()
    }
    schedule(opts.firstRunDelayMs ?? 60_000)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }

  return { runOnce, start }
}
