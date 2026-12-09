import { describe, it, expect, vi, beforeEach } from 'vitest'

describe('fetchGitContext', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('returns contexts on success', async () => {
    const mockContexts = [
      { repoRoot: '/repo', repoName: 'repo', branch: 'feat', baseBranch: 'main', aheadBy: 3, files: [] }
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ contexts: mockContexts })
      })
    )

    const { fetchGitContext } = await import('./store.js')
    const result = await fetchGitContext('thread-1')
    expect(result).toEqual(mockContexts)
  })

  it('returns null on HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }))

    const { fetchGitContext } = await import('./store.js')
    const result = await fetchGitContext('thread-1')
    expect(result).toBe(null)
  })

  it('returns null on network error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')))

    const { fetchGitContext } = await import('./store.js')
    const result = await fetchGitContext('thread-1')
    expect(result).toBe(null)
  })
})

const ok = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body) })

describe('loadGitContext (one copy per thread for the header and both diff panels)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    const { clearGitCaches } = await import('./store.js')
    clearGitCaches()
  })

  it('shares one request among callers while it is in flight and while fresh', async () => {
    let release!: (v: unknown) => void
    const fetchMock = vi.fn().mockReturnValue(new Promise((r) => (release = r)))
    vi.stubGlobal('fetch', fetchMock)
    const { loadGitContext } = await import('./store.js')
    const header = loadGitContext('t1')
    const sidebar = loadGitContext('t1')
    const content = loadGitContext('t1')
    release(ok({ contexts: [{ repoRoot: '/r' }] }))
    expect(await header).toEqual([{ repoRoot: '/r' }])
    expect(await sidebar).toBe(await header)
    expect(await content).toBe(await header)
    expect(await loadGitContext('t1')).toBe(await header)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fetches again once the copy is older than maxAgeMs, and per thread', async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(ok({ contexts: [] })))
    vi.stubGlobal('fetch', fetchMock)
    const { loadGitContext } = await import('./store.js')
    await loadGitContext('t1')
    await loadGitContext('t2')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await loadGitContext('t1', { maxAgeMs: 0 })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('keeps no failed result, and invalidateGitContext forces a new request', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockImplementation(() => Promise.resolve(ok({ contexts: [{ repoRoot: '/r' }] })))
    vi.stubGlobal('fetch', fetchMock)
    const { loadGitContext, invalidateGitContext } = await import('./store.js')
    expect(await loadGitContext('t1')).toBe(null)
    expect(await loadGitContext('t1')).toEqual([{ repoRoot: '/r' }])
    invalidateGitContext('t1')
    await loadGitContext('t1')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('bumps gitContextVersion when a new copy lands, so every view re-reads it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => Promise.resolve(ok({ contexts: [] })))
    )
    const { loadGitContext, gitContextVersion } = await import('./store.js')
    const before = gitContextVersion()
    await loadGitContext('t1')
    expect(gitContextVersion()).toBe(before + 1)
    await loadGitContext('t1')
    expect(gitContextVersion()).toBe(before + 1)
  })
})

describe('contextsFor', () => {
  it('shows a copy only for the thread it was fetched for', async () => {
    const { contextsFor } = await import('./store.js')
    const ctxs = [{ repoRoot: '/r' }] as never
    expect(contextsFor({ tid: 'a', ctxs }, 'a')).toBe(ctxs)
    expect(contextsFor({ tid: 'a', ctxs }, 'b')).toBe(null)
    expect(contextsFor(undefined, 'a')).toBe(null)
    expect(contextsFor({ tid: '', ctxs: null }, '')).toBe(null)
  })
})

describe('diffViewMode', () => {
  const load = async (stored: Record<string, string>) => {
    vi.resetModules()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => stored[k] ?? null,
      setItem: (k: string, v: string) => void (stored[k] = v)
    })
    return import('./store.js')
  }

  it('starts unified and remembers the choice for the next page load', async () => {
    const stored: Record<string, string> = {}
    const first = await load(stored)
    expect(first.diffViewMode()).toBe('unified')
    first.setDiffViewMode('split')
    const next = await load(stored)
    expect(next.diffViewMode()).toBe('split')
    vi.unstubAllGlobals()
  })
})
