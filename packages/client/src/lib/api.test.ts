import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { apiFetch } from './api.js'

describe('apiFetch', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('prefixes the base path once, with or without a leading slash', async () => {
    const f = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', f)
    await apiFetch('/api/threads')
    await apiFetch('api/orgs', { method: 'POST' })
    expect(f).toHaveBeenNthCalledWith(1, '/api/threads')
    expect(f).toHaveBeenNthCalledWith(2, '/api/orgs', { method: 'POST' })
  })
})

// Files another workstream owns (git panel, git context in the header); they move to apiFetch with that work.
const NOT_YET = new Set(['features/workspace/panels/GitPanel.tsx', 'features/workspace/WorkspaceHeaderContent.tsx'])

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return sources(p)
    return /\.(ts|tsx)$/.test(name) && !name.endsWith('.test.ts') ? [p] : []
  })
}

describe('client API calls', () => {
  it('go through apiFetch, never a raw fetch of an /api path', () => {
    const root = join(__dirname, '..')
    const raw = /(?<![\w.])fetch\(\s*(['`])\/api\//
    const offenders = sources(root)
      .map((p) => relative(root, p))
      .filter((rel) => !NOT_YET.has(rel) && raw.test(readFileSync(join(root, rel), 'utf8')))
    expect(offenders).toEqual([])
  })
})
