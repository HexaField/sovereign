// @vitest-environment jsdom
// The Work tab in a DOM: rows, the three sorts, Add / Move / Release through the API, a refusal shown inline,
// finished items collapsed, and an open row staying open across a reload. With cards on: a row with a Forge node
// opens its Forge card (it hands the item to `onOpenCard`), a row with none says so. Then the card itself (WorkCard,
// drawn in the workspace): its header row (Back, the item, Move and Release, the view picker), the Forge's tabs, its
// reads, and work-card.ts, the open card's one signal.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import type { WorkNode } from '@sovereign/core/forge'
import WorkView from './WorkView.js'
import WorkCard from './WorkCard.js'
import { createForgeApi } from './api.js'
import { panelOpen, setPanelOpen } from './thread-panel.js'
import { closeWorkCard, openWorkCard, syncWorkCard, workCard } from './work-card.js'
import { setSplitState, splitState, type WorkspaceView } from '../workspace/store.js'
import { body, review, structure } from './review/review-fixture.js'
import type { ItemsApi } from './work-api.js'
import type { WorkItem } from './work-model.js'

const NOW = Date.now()
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const H = 3_600_000

const base = {
  kind: 'pr' as const,
  repo: 'acme/app',
  url: 'https://github.com/acme/app/pull/1',
  events: [],
  transientState: null
}
const failing: WorkItem = {
  ...base,
  taskId: 'task://p7',
  number: 7,
  title: 'Fix the login loop',
  state: 'open',
  checks: 'failing',
  review: 'review_required',
  transientState: 'Fixing the flaky test',
  comments: 3,
  activityAt: ago(2 * H),
  ownActivityAt: ago(30 * H)
}
const ready: WorkItem = {
  ...base,
  taskId: 'task://p8',
  number: 8,
  title: 'Add dark mode',
  state: 'open',
  checks: 'passing',
  review: 'approved',
  activityAt: ago(5 * H),
  ownActivityAt: ago(H)
}
const merged: WorkItem = {
  ...base,
  taskId: 'task://p3',
  number: 3,
  title: 'Old fix',
  state: 'merged',
  activityAt: ago(90 * H)
}

const threads = [
  { id: 'thread-a', label: 'Login work' },
  { id: 'thread-b', label: 'Release' }
]

const store = new Map<string, string>()
const localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v)
}
beforeEach(() => {
  store.clear()
  vi.stubGlobal('localStorage', localStorage)
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})
const flush = () => new Promise((r) => setTimeout(r, 0))

function fakeApi(initial: WorkItem[]) {
  let current = initial
  const api = {
    list: vi.fn(async () => current),
    add: vi.fn(async (_t: string, item: string) => {
      if (item === 'evil/repo#1') throw new Error('evil/repo#1 by mallory: author not in forge.trustedAuthors')
      current = [...current, { ...failing, taskId: 'task://n', number: 99, title: 'Added' }]
    }),
    move: vi.fn(async (_t: string, taskId: string) => {
      current = current.filter((i) => i.taskId !== taskId)
    }),
    release: vi.fn(async (_t: string, taskId: string) => {
      current = current.filter((i) => i.taskId !== taskId)
    })
  }
  return {
    api: api as unknown as ItemsApi & typeof api,
    set: (next: WorkItem[]) => (current = next),
    get: () => current
  }
}

function mount(fake: ReturnType<typeof fakeApi>, onOpenCard?: (item: WorkItem) => void) {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const [items, setItems] = createSignal<WorkItem[]>(fake.get())
  const reload = async () => {
    setItems(await fake.api.list('thread-a'))
  }
  dispose = render(
    () => (
      <WorkView
        threadId="thread-a"
        items={items()}
        loading={false}
        error={null}
        threads={threads}
        api={fake.api}
        reload={reload}
        onOpenCard={onOpenCard}
      />
    ),
    root
  )
  return { root, reload }
}

const rows = (root: HTMLElement) => [...root.querySelectorAll('[data-testid="work-item"]')] as HTMLElement[]
const numbers = (root: HTMLElement) =>
  rows(root).map((r) => r.querySelector('[data-testid="work-item-link"]')!.textContent)
const sections = (root: HTMLElement) => [...root.querySelectorAll('[data-testid="work-section"]')] as HTMLElement[]
const pick = (root: HTMLElement, sort: string) => {
  const select = root.querySelector('[data-testid="work-sort"]') as HTMLSelectElement
  select.value = sort
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('WorkView', () => {
  it('shows each item with its state, CI, review, comments, status line and times', () => {
    const { root } = mount(fakeApi([failing]))
    const [row] = rows(root)
    expect(row.querySelector('[data-testid="work-item-state"]')?.textContent).toBe('In review')
    expect(row.querySelector('[data-testid="work-item-ci"]')?.textContent).toBe('CI failing')
    expect(row.textContent).toContain('Review needed')
    expect(row.textContent).toContain('3 comments')
    expect(row.querySelector('[data-testid="work-item-status"]')?.textContent).toBe('Fixing the flaky test')
    expect(row.querySelector('[data-testid="work-item-times"]')?.textContent).toBe('Updated 2h ago · You 1d ago')
    expect(row.querySelector('a')?.getAttribute('href')).toBe(failing.url)
    expect(root.querySelector('[data-testid="work-count"]')?.textContent).toBe('1 open')
  })

  it('groups by priority by default and keeps finished items collapsed at the bottom', () => {
    const { root } = mount(fakeApi([merged, ready, failing]))
    expect(sections(root).map((s) => s.dataset.section)).toEqual(['needs-you', 'ready', 'done'])
    expect(numbers(root)).toEqual(['app#7', 'app#8'])
    expect(root.querySelector('[data-testid="work-count"]')?.textContent).toBe('2 open')
    ;(root.querySelector('[data-testid="work-done-toggle"]') as HTMLButtonElement).click()
    expect(numbers(root)).toEqual(['app#7', 'app#8', 'app#3'])
  })

  it('Latest activity and Latest by us reorder one flat list, and the choice is remembered', () => {
    const { root } = mount(fakeApi([ready, failing]))
    pick(root, 'activity')
    expect(sections(root).map((s) => s.dataset.section)).toEqual(['all'])
    expect(numbers(root)).toEqual(['app#7', 'app#8'])
    pick(root, 'own')
    expect(numbers(root)).toEqual(['app#8', 'app#7'])
    expect(localStorage.getItem('sovereign.work.sort')).toBe('own')
  })

  it('says so when the thread owns nothing', () => {
    const { root } = mount(fakeApi([]))
    expect(root.textContent).toContain('No pull requests or issues here yet')
  })

  it('Add takes the typed item and shows the refusal reason inline', async () => {
    const fake = fakeApi([failing])
    const { root } = mount(fake)
    const input = root.querySelector('input[aria-label="Add a GitHub item"]') as HTMLInputElement
    const form = root.querySelector('form')!

    input.value = 'evil/repo#1'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(fake.api.add).toHaveBeenCalledWith('thread-a', 'evil/repo#1')
    expect(root.querySelector('[role="alert"]')?.textContent).toMatch(/author not in forge\.trustedAuthors/)
    expect(input.value).toBe('evil/repo#1')

    input.value = ' acme/app#99 '
    input.dispatchEvent(new Event('input', { bubbles: true }))
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(fake.api.add).toHaveBeenLastCalledWith('thread-a', 'acme/app#99')
    expect(root.querySelector('[role="alert"]')).toBeNull()
    expect(rows(root)).toHaveLength(2)
    expect(input.value).toBe('')
  })

  it('Move to thread… and Release call the API for that item, offering the other threads only', async () => {
    const fake = fakeApi([failing, ready])
    const { root } = mount(fake)
    expect(rows(root)[0].querySelector('select')).toBeNull()
    ;(rows(root)[0].querySelector('button[aria-expanded]') as HTMLButtonElement).click()
    const select = rows(root)[0].querySelector('select') as HTMLSelectElement
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Move to thread…', 'Release'])
    select.value = 'thread-b'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(fake.api.move).toHaveBeenCalledWith('thread-a', 'task://p7', 'thread-b')
    expect(rows(root)).toHaveLength(1)

    ;(rows(root)[0].querySelector('button[aria-expanded]') as HTMLButtonElement).click()
    const release = [...rows(root)[0].querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Release')!
    release.click()
    await flush()
    expect(fake.api.release).toHaveBeenCalledWith('thread-a', 'task://p8')
    expect(rows(root)).toHaveLength(0)
  })

  it('an open row stays open across a reload', async () => {
    const fake = fakeApi([failing])
    const { root, reload } = mount(fake)
    ;(rows(root)[0].querySelector('button[aria-expanded]') as HTMLButtonElement).click()
    fake.set([{ ...failing }, ready])
    await reload()
    expect(rows(root)).toHaveLength(2)
    expect(rows(root)[0].querySelector('select')).not.toBeNull()
  })
})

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
function forgeServer(over: { graph?: number; node?: number } = {}) {
  const calls: string[] = []
  const window = {
    membrane: 'acme',
    nodes: [node, linked],
    edges: [{ from: NODE, to: linked.id, kind: 'references', source: 'forge' }],
    workstreams: [],
    milestones: [],
    concepts: []
  }
  const answers: Record<string, () => { status: number; json: unknown }> = {
    '/api/forge': () => ({ status: over.graph ?? 200, json: window }),
    '/api/forge/node': () => ({ status: over.node ?? 200, json: { node } }),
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

const inForge = (item: WorkItem): WorkItem => ({
  ...item,
  nodeId: `github:github.com/acme/app#${item.number}`,
  membrane: 'acme'
})
const byId = (testid: string) => document.querySelector<HTMLElement>(`[data-testid="${testid}"]`)
async function until(ready: () => unknown): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (ready()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timed out')
}
const openRow = (root: HTMLElement, i = 0) =>
  rows(root)[i].querySelector<HTMLButtonElement>('[data-testid="work-item-open"]')!.click()

describe('WorkView with Forge cards', () => {
  it('a row with a Forge node hands its item to onOpenCard; the list stays as it was', () => {
    const opened: WorkItem[] = []
    const { root } = mount(fakeApi([inForge(failing), inForge(ready)]), (item) => void opened.push(item))
    pick(root, 'own')
    openRow(root, 1)
    expect(opened.map((i) => i.taskId)).toEqual(['task://p7'])
    expect(byId('work-card')).toBeNull()
    expect(numbers(root)).toEqual(['app#8', 'app#7'])
    expect(rows(root)[1].querySelector('select')).toBeNull()
  })

  it('a row with no Forge node says so and folds out Move and Release instead', () => {
    const opened: WorkItem[] = []
    const { root } = mount(fakeApi([failing, inForge(ready)]), (item) => void opened.push(item))
    const [none, synced] = rows(root)
    expect(none.querySelector('[data-testid="work-item-no-node"]')?.textContent).toBe('Not in the Forge yet')
    expect(synced.querySelector('[data-testid="work-item-no-node"]')).toBeNull()
    openRow(root)
    expect(opened).toEqual([])
    expect(rows(root)[0].querySelector('select')).not.toBeNull()
  })
})

function mountCard(item: WorkItem, opts: { desktop?: boolean; graph?: number; node?: number } = {}) {
  const server = forgeServer(opts)
  const fake = fakeApi([item])
  const log: string[] = []
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(
    () => (
      <div class="relative">
        <WorkCard
          threadId="thread-a"
          item={item}
          threads={() => threads}
          narrow={false}
          desktop={opts.desktop ?? true}
          api={server.api}
          items={fake.api}
          onBack={() => void log.push('back')}
          onClose={() => void log.push('close')}
          onSelectView={(v: WorkspaceView) => void log.push(`view:${v}`)}
          onOpenThread={(id) => void log.push(`thread:${id}`)}
        />
      </div>
    ),
    root
  )
  return { root, fake, log, calls: server.calls }
}
const header = () => byId('work-card-header')!
const headerButton = (text: string) =>
  [...header().querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement

describe('WorkCard (in the workspace)', () => {
  it("opens the item's Forge card expanded, with the Forge's tabs and the window's links", async () => {
    const { calls } = mountCard(inForge(failing))
    await until(() => byId('forge-card-title'))
    expect(byId('forge-card-title')?.textContent).toBe('Fix the login loop')
    expect(calls).toEqual(
      expect.arrayContaining([
        `/api/forge/node?membrane=acme&node=${encodeURIComponent(NODE)}`,
        '/api/forge/overlay?membrane=acme'
      ])
    )
    expect(calls.some((c) => c.startsWith('/api/forge?membrane=acme'))).toBe(true)
    // Expanded over the whole area, under the header row
    expect(byId('forge-card-box')?.className).toContain('inset-0')
    expect(byId('work-card')!.contains(byId('forge-card-box'))).toBe(true)
    for (const t of ['overview', 'review', 'graph']) expect(byId(`forge-card-tab-${t}`)).not.toBeNull()
    byId('forge-card-tab-graph')!.click()
    await until(() => byId('forge-card-tab-graph')?.getAttribute('aria-selected') === 'true')
    byId('forge-card-tab-overview')!.click()
    await until(() => document.body.textContent?.includes('Login page'))
  })

  it('its header row holds Back, the item, Move and Release, and the view picker at the right end', async () => {
    const { log } = mountCard(inForge(failing))
    expect(header().className).toContain('h-10')
    expect(byId('work-card-label')?.textContent).toBe('app#7')
    expect(header().querySelector('select')).not.toBeNull()
    expect(headerButton('Release')).toBeDefined()
    expect(header().lastElementChild?.getAttribute('data-testid')).toBe('view-picker')

    byId('view-picker')!.click()
    const review = [...document.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Review')
    ;(review as HTMLButtonElement).click()
    byId('work-card-back')!.click()
    await until(() => byId('forge-card-close'))
    byId('forge-card-close')!.click()
    expect(log).toEqual(['view:review', 'back', 'close'])
  })

  it('on a phone the view picker starts the row, as on the Review row', () => {
    mountCard(inForge(failing), { desktop: false })
    expect(header().firstElementChild?.getAttribute('data-testid')).toBe('view-picker')
    expect(byId('work-card-back')?.textContent?.trim()).toBe('‹')
  })

  it('Move and Release act on the item and close the card; a refusal shows in the row and keeps it', async () => {
    const moved = mountCard(inForge(failing))
    const select = header().querySelector('select') as HTMLSelectElement
    expect([...select.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Move to thread…', 'Release'])
    select.value = 'thread-b'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(moved.fake.api.move).toHaveBeenCalledWith('thread-a', 'task://p7', 'thread-b')
    expect(moved.log).toEqual(['close'])
    dispose?.()
    document.body.innerHTML = ''

    const released = mountCard(inForge(ready))
    released.fake.api.release.mockRejectedValueOnce(new Error('the item is busy'))
    headerButton('Release').click()
    await flush()
    expect(released.fake.api.release).toHaveBeenCalledWith('thread-a', 'task://p8')
    expect(header().querySelector('[role="alert"]')?.textContent).toBe('the item is busy')
    expect(released.log).toEqual([])
  })

  it('a finished item has no Move or Release', () => {
    mountCard(inForge(merged))
    expect(header().querySelector('select')).toBeNull()
    expect(headerButton('Release')).toBeUndefined()
  })

  it('opens from the node read when the window read fails, and says so when the node is gone', async () => {
    mountCard(inForge(failing), { graph: 500 })
    await until(() => byId('forge-card-title'))
    expect(byId('forge-card-title')?.textContent).toBe('Fix the login loop')
    dispose?.()
    document.body.innerHTML = ''

    mountCard({ ...inForge(failing), nodeId: 'github:github.com/acme/app#70' }, { node: 404 })
    await until(() => byId('work-card')?.querySelector('[role="alert"]'))
    expect(byId('work-card')!.textContent).toContain('This item is not in the Forge yet.')
  })
})

describe('work-card.ts: the open card', () => {
  afterEach(() => closeWorkCard())

  it('opening closes the thread panel and shows the workspace when the chat covers it', () => {
    setSplitState('chat')
    setPanelOpen(true)
    openWorkCard('thread-a', inForge(failing))
    expect(workCard()).toEqual({ threadId: 'thread-a', item: inForge(failing) })
    expect(panelOpen()).toBe(false)
    expect(splitState()).toBe('split')
  })

  it('an item with no Forge node opens nothing', () => {
    openWorkCard('thread-a', failing)
    expect(workCard()).toBeNull()
  })

  it("follows its item through the thread's list and closes once the item has left it", () => {
    openWorkCard('thread-a', inForge(failing))
    const fresher = { ...inForge(failing), title: 'Fix the login loop for good' }
    syncWorkCard('thread-b', [])
    expect(workCard()?.item.title).toBe('Fix the login loop')
    syncWorkCard('thread-a', [fresher, inForge(ready)])
    expect(workCard()?.item.title).toBe('Fix the login loop for good')
    syncWorkCard('thread-a', [failing])
    expect(workCard()).toBeNull()
    openWorkCard('thread-a', inForge(failing))
    syncWorkCard('thread-a', [inForge(ready)])
    expect(workCard()).toBeNull()
  })
})
