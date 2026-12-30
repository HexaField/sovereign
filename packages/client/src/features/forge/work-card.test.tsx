// @vitest-environment jsdom
// The Work view's detail pane in a DOM: WorkCard, an item's full Forge card (the Forge's tabs, its reads, its
// fallbacks), and its header row on a desktop (the item, Move and Release through the items API, a refusal shown
// next to them, the close back to the commit graph). On a phone the card draws no row: ItemActions goes in the
// phone header, compact.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { render } from 'solid-js/web'
import type { WorkNode } from '@sovereign/core/forge'
import WorkCard, { ItemActions } from './WorkCard.js'
import { createForgeApi } from './api.js'
import { body, review, structure } from './review/review-fixture.js'
import type { ItemsApi, WorkItem } from '../work/api.js'

const item = (over: Partial<WorkItem> = {}): WorkItem => ({
  taskId: 'task://p7',
  kind: 'pr',
  number: 7,
  title: 'Fix the login loop',
  url: 'https://github.com/acme/app/pull/7',
  state: 'open',
  checks: 'failing',
  transientState: null,
  comments: null,
  head: 'fix-login',
  base: 'main',
  updatedAt: null,
  ownActivityAt: null,
  mergeable: null,
  reviewState: null,
  nodeId: 'github:github.com/acme/app#7',
  membrane: 'acme',
  branch: null,
  worktree: null,
  ...over
})

const threads = [
  { id: 'thread-a', label: 'Login work' },
  { id: 'thread-b', label: 'Release' },
  { id: 'thread-c', label: 'Old', archived: true },
  { id: 'thread-d', label: 'Presence', presence: 'internal' }
]

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})
const flush = () => new Promise((r) => setTimeout(r, 0))

function fakeItems() {
  const api = {
    add: vi.fn(async () => {}),
    move: vi.fn(async () => {}),
    release: vi.fn(async () => {})
  }
  return api as ItemsApi & typeof api
}

const NODE = 'github:github.com/acme/app#7'
const node: WorkNode = {
  id: NODE,
  forge: 'github',
  kind: 'change',
  repo: 'acme/app',
  number: 7,
  title: 'Fix the login loop',
  url: 'https://github.com/acme/app/pull/7',
  state: 'open',
  labels: [],
  assignees: [],
  reviewers: [],
  zone: 'present',
  workstreams: [],
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  structure: { state: 'ready', path: '/work/app', base: structure.base, head: structure.head }
} as WorkNode
const linked = { ...node, id: 'github:github.com/acme/app#5', number: 5, title: 'Login page', structure: undefined }

/** The Forge routes the card reads; `graph` and `node` answer as the test sets them. */
function forgeServer(over: { graph?: number; node?: number; issue?: boolean } = {}) {
  const calls: string[] = []
  const main: WorkNode = over.issue ? ({ ...node, kind: 'issue', structure: undefined } as WorkNode) : node
  const window = {
    membrane: 'acme',
    nodes: [main, linked],
    edges: [{ from: NODE, to: linked.id, kind: 'references', source: 'forge' }],
    workstreams: [],
    milestones: [],
    concepts: []
  }
  const answers: Record<string, () => { status: number; json: unknown }> = {
    '/api/forge': () => ({ status: over.graph ?? 200, json: window }),
    '/api/forge/node': () => ({ status: over.node ?? 200, json: { node: main } }),
    '/api/forge/overlay': () => ({ status: 200, json: { overlays: [] } }),
    '/api/forge/body': () => ({ status: 200, json: { body } }),
    '/api/graphcoder/structure/cached': () => ({ status: 200, json: { state: 'ready', structure } }),
    '/api/graphcoder/change-map': () => ({ status: 200, json: review }),
    '/api/graphcoder/patch': () => ({ status: 200, json: { base: structure.base, head: structure.head, files: {} } })
  }
  const fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    const a = answers[url.split('?')[0]]?.() ?? { status: 404, json: { error: 'not found' } }
    return new Response(JSON.stringify(a.json), { status: a.status })
  }) as typeof globalThis.fetch
  // The card's graph and review parts read through the default fetch.
  vi.stubGlobal('fetch', fetch)
  return { api: createForgeApi(fetch), calls }
}

const byId = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`)
async function until(ready: () => unknown): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (ready()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timed out')
}

function mountCard(it: WorkItem, opts: { narrow?: boolean; graph?: number; node?: number; issue?: boolean } = {}) {
  const server = forgeServer(opts)
  const items = fakeItems()
  const log: string[] = []
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(
    () => (
      <div class="relative">
        <WorkCard
          threadId="thread-a"
          repo="acme/app"
          item={it}
          threads={() => threads}
          narrow={opts.narrow ?? false}
          api={server.api}
          items={items}
          onClose={() => void log.push('close')}
          onChanged={() => void log.push('changed')}
          onOpenThread={(id) => void log.push(`thread:${id}`)}
        />
      </div>
    ),
    root
  )
  return { root, items, log, calls: server.calls }
}
const header = () => byId('work-card-header')!
const headerButton = (text: string) =>
  [...header().querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement

describe('WorkCard (the Work view detail pane)', () => {
  it("opens the item's Forge card expanded, with the Forge's tabs and the window's links", async () => {
    const { calls } = mountCard(item())
    await until(() => byId('forge-card-title'))
    expect(byId('forge-card-title')?.textContent).toBe('Fix the login loop')
    expect(calls).toEqual(
      expect.arrayContaining([
        `/api/forge/node?membrane=acme&node=${encodeURIComponent(NODE)}`,
        '/api/forge/overlay?membrane=acme'
      ])
    )
    expect(calls.some((c) => c.startsWith('/api/forge?membrane=acme'))).toBe(true)
    // Expanded over the pane, under the header row
    expect(byId('forge-card-box')?.className).toContain('inset-0')
    expect(byId('work-card')!.contains(byId('forge-card-box'))).toBe(true)
    for (const t of ['overview', 'review', 'graph']) expect(byId(`forge-card-tab-${t}`)).not.toBeNull()
    byId('forge-card-tab-graph')!.click()
    await until(() => byId('forge-card-tab-graph')?.getAttribute('aria-selected') === 'true')
    byId('forge-card-tab-overview')!.click()
    await until(() => document.body.textContent?.includes('Login page'))
  })

  it('an issue card fills the pane too, on a desktop and on a phone', async () => {
    for (const narrow of [false, true]) {
      mountCard(item({ kind: 'issue' }), { issue: true, narrow })
      await until(() => byId('forge-card-title'))
      expect(byId('forge-card-box')?.className).toContain('inset-0')
      expect(byId('forge-card-box')?.className).not.toContain('top-[18%]')
      dispose?.()
      document.body.innerHTML = ''
    }
  })

  it('its header row holds the item, Move and Release, and the one close; the card has no close or size button', async () => {
    const { log } = mountCard(item())
    expect(header().className).toContain('h-10')
    expect(byId('work-card-label')?.textContent).toBe('app#7 Fix the login loop')
    expect(header().querySelector('[data-testid="work-item-actions"]')).not.toBeNull()
    expect(header().lastElementChild?.getAttribute('data-testid')).toBe('work-card-close')
    await until(() => byId('forge-card-tab-review'))
    expect(byId('forge-card-close')).toBeNull()
    expect(byId('forge-card-expand')).toBeNull()
    byId('work-card-close')!.click()
    expect(log).toEqual(['close'])
  })

  it('Move offers the open threads other than this one; Move and Release call the API, then onChanged', async () => {
    const moved = mountCard(item())
    const select = header().querySelector('select') as HTMLSelectElement
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Move to thread…', 'Release'])
    select.value = 'thread-b'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(moved.items.move).toHaveBeenCalledWith('thread-a', 'task://p7', 'thread-b')
    expect(moved.log).toEqual(['changed'])
    dispose?.()
    document.body.innerHTML = ''

    const released = mountCard(item({ taskId: 'task://p8', number: 8 }))
    headerButton('Release').click()
    await flush()
    expect(released.items.release).toHaveBeenCalledWith('thread-a', 'task://p8')
    expect(released.log).toEqual(['changed'])
  })

  it('a refusal shows next to the controls and keeps the card', async () => {
    const { items, log } = mountCard(item())
    items.release.mockRejectedValueOnce(new Error('the item is busy'))
    headerButton('Release').click()
    await flush()
    expect(header().querySelector('[role="alert"]')?.textContent).toBe('the item is busy')
    expect(log).toEqual([])
    expect(byId('work-card')).not.toBeNull()
  })

  it('a finished item has no Move or Release', () => {
    mountCard(item({ state: 'merged' }))
    expect(header().querySelector('select')).toBeNull()
    expect(headerButton('Release')).toBeUndefined()
  })

  it('on a phone draws no header row of its own', async () => {
    mountCard(item(), { narrow: true })
    expect(byId('work-card-header')).toBeNull()
    await until(() => byId('forge-card-title'))
  })

  it('opens from the node read when the window read fails, and says so when the node is gone', async () => {
    mountCard(item(), { graph: 500 })
    await until(() => byId('forge-card-title'))
    expect(byId('forge-card-title')?.textContent).toBe('Fix the login loop')
    dispose?.()
    document.body.innerHTML = ''

    mountCard(item({ nodeId: 'github:github.com/acme/app#70' }), { node: 404 })
    await until(() => byId('work-card-error'))
    expect(byId('work-card-error')!.textContent).toBe('This item is not in the Forge yet.')
  })

  it('an item no sync holds yet says so without a read, and keeps its Move and Release', async () => {
    const { calls } = mountCard(item({ nodeId: null, membrane: null }))
    await flush()
    expect(byId('work-card-error')?.textContent).toBe('This item is not in the Forge yet.')
    expect(calls).toEqual([])
    expect(headerButton('Release')).toBeDefined()
  })
})

describe('ItemActions in the phone header', () => {
  it('is compact: a short Move label', () => {
    const root = document.createElement('div')
    document.body.appendChild(root)
    dispose = render(
      () => (
        <ItemActions
          threadId="thread-a"
          repo="acme/app"
          item={item()}
          threads={() => threads}
          compact
          items={fakeItems()}
          onChanged={() => {}}
        />
      ),
      root
    )
    expect(root.querySelector('option')?.textContent).toBe('Move…')
    expect(root.querySelector('select')?.getAttribute('aria-label')).toBe('Move acme/app#7 to another thread')
  })
})
