// @vitest-environment jsdom
// The Work tab in a DOM: rows, the three sorts, Add / Move / Release through the API, a refusal shown inline,
// finished items collapsed, and an open row staying open across a reload.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import WorkView from './WorkView.js'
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

function mount(fake: ReturnType<typeof fakeApi>) {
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
