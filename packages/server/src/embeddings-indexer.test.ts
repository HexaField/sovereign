import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import { createEmbeddingsIndexer, type EmbeddingsIndexConfig } from './embeddings-indexer.js'

const cfg = (over: Partial<EmbeddingsIndexConfig> = {}): EmbeddingsIndexConfig => ({
  enabled: true,
  intervalMinutes: 10,
  sources: [{ collection: 'memory', root: '.', globs: ['MEMORY.md'] }],
  ...over
})

describe('createEmbeddingsIndexer', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const make = (
    config: EmbeddingsIndexConfig,
    sync = vi.fn().mockResolvedValue({ indexed: 1, skipped: 0, removed: 0, failed: [] })
  ) => {
    const warn = vi.fn()
    const info = vi.fn()
    const indexer = createEmbeddingsIndexer({
      configDir: '/cfg',
      dbPath: '/data/embeddings.db',
      getConfig: () => config,
      sync,
      log: { warn, info },
      firstRunDelayMs: 1000
    })
    return { indexer, sync, warn, info }
  }

  it('resolves relative roots against the config dir and keeps absolute ones', async () => {
    const { indexer, sync } = make(
      cfg({
        sources: [
          { collection: 'a', root: '.', globs: ['*.md'] },
          { collection: 'b', root: 'sub', globs: ['*.md'] },
          { collection: 'c', root: '/abs', globs: ['*.md'] }
        ]
      })
    )
    await indexer.runOnce()
    expect(sync.mock.calls[0][0].map((s: { root: string }) => s.root)).toEqual([
      path.resolve('/cfg'),
      path.resolve('/cfg/sub'),
      '/abs'
    ])
  })

  it('runs shortly after start, then every interval, and stops on request', async () => {
    const { indexer, sync } = make(cfg())
    const stop = indexer.start()
    expect(sync).not.toHaveBeenCalled() // never blocks startup
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(sync).toHaveBeenCalledTimes(2)
    stop()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('never overlaps runs', async () => {
    const releases: Array<() => void> = []
    const sync = vi.fn(
      () => new Promise((r) => releases.push(() => r({ indexed: 0, skipped: 0, removed: 0, failed: [] })))
    )
    const { indexer } = make(cfg(), sync)
    const first = indexer.runOnce()
    expect(await indexer.runOnce()).toBeNull() // second call while one is running
    expect(sync).toHaveBeenCalledTimes(1)
    releases[0]()
    await first
    const third = indexer.runOnce()
    expect(sync).toHaveBeenCalledTimes(2)
    releases[1]()
    await third
  })

  it('fails soft: logs a warning, keeps its timer, and recovers on the next interval', async () => {
    const sync = vi
      .fn()
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:9092'))
      .mockResolvedValue({ indexed: 3, skipped: 0, removed: 0, failed: [] })
    const { indexer, warn, info } = make(cfg(), sync)
    const stop = indexer.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('ECONNREFUSED')
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(sync).toHaveBeenCalledTimes(2)
    expect(info).toHaveBeenCalled()
    stop()
  })

  it('warns about each file a run could not index, and that the run had failures', async () => {
    const failed = [{ file: '/cfg/memory/a.md', collection: 'daily-notes', error: 'model exploded' }]
    const { indexer, warn, info } = make(
      cfg(),
      vi.fn().mockResolvedValue({ indexed: 2, skipped: 0, removed: 0, failed })
    )
    expect(await indexer.runOnce()).toMatchObject({ indexed: 2, failed })
    expect(warn.mock.calls.map((c) => c[0])).toEqual([
      '[embeddings] failed to index /cfg/memory/a.md (daily-notes): model exploded',
      '[embeddings] index run had 1 failed files, retrying next interval'
    ])
    expect(info).toHaveBeenCalled()
  })

  it('does nothing when disabled, and reads the config at every run', async () => {
    let config = cfg({ enabled: false })
    const sync = vi.fn().mockResolvedValue({ indexed: 0, skipped: 0, removed: 0, failed: [] })
    const indexer = createEmbeddingsIndexer({
      configDir: '/cfg',
      dbPath: '/data/embeddings.db',
      getConfig: () => config,
      sync,
      log: { warn: vi.fn(), info: vi.fn() },
      firstRunDelayMs: 1000
    })
    const stop = indexer.start()
    await vi.advanceTimersByTimeAsync(1000)
    expect(sync).not.toHaveBeenCalled()
    config = cfg()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(sync).toHaveBeenCalledTimes(1)
    stop()
  })
})
