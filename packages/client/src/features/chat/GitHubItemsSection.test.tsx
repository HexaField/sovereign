// @vitest-environment jsdom
// Thread settings' "GitHub items" in a DOM: the list renders, Add / Move / Release call the API, a refusal shows
// its reason, and a task event reloads the list.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { GitHubItemsSection, itemStatus, type ItemsApi, type OwnedItem } from './GitHubItemsSection.js'

const pr: OwnedItem = {
  taskId: 'task://p7',
  kind: 'pr',
  repo: 'acme/app',
  number: 7,
  title: 'Fix the login loop',
  url: 'https://github.com/acme/app/pull/7',
  state: 'draft',
  checks: 'failing',
  review: 'changes_requested',
  events: ['ci', 'reviews']
}
const issue: OwnedItem = {
  taskId: 'task://i12',
  kind: 'issue',
  repo: 'acme/app',
  number: 12,
  title: 'Crash on start',
  url: 'https://github.com/acme/app/issues/12',
  state: 'open',
  events: []
}

const threads = [
  { id: 'thread-a', label: 'Login work' },
  { id: 'thread-b', label: 'Release' }
]

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

const flush = () => new Promise((r) => setTimeout(r, 0))

function fakeApi(initial: OwnedItem[]) {
  let current = initial
  const api = {
    list: vi.fn(async () => current),
    add: vi.fn(async (_t: string, item: string) => {
      if (item === 'evil/repo#1') throw new Error('evil/repo#1 by mallory: author not in forge.trustedAuthors')
      current = [...current, { ...issue, taskId: 'task://n', number: 99, title: 'Added' }]
      return current
    }),
    move: vi.fn(async (_t: string, taskId: string) => {
      current = current.filter((i) => i.taskId !== taskId)
      return current
    }),
    release: vi.fn(async (_t: string, taskId: string) => {
      current = current.filter((i) => i.taskId !== taskId)
      return current
    }),
    set: (next: OwnedItem[]) => void (current = next)
  }
  return api as ItemsApi & typeof api
}

function mount(api: ItemsApi, threadId = 'thread-a') {
  let fire = () => {}
  const events = vi.fn((onChange: () => void) => {
    fire = onChange
    return () => {}
  })
  const [id, setId] = createSignal(threadId)
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(() => <GitHubItemsSection threadId={id()} threads={threads} api={api} events={events} />, root)
  return { root, fire: () => fire(), setId, events }
}

const rows = (root: HTMLElement) => [...root.querySelectorAll('[data-testid="github-item"]')] as HTMLElement[]
/** Open an item's details: the row's toggle button. */
const expand = (row: HTMLElement) => (row.querySelector('button[aria-expanded]') as HTMLButtonElement).click()

describe('GitHubItemsSection', () => {
  it("lists the thread's items as number, repository and state; details only once expanded", async () => {
    const api = fakeApi([pr, issue])
    const { root } = mount(api)
    await flush()
    expect(api.list).toHaveBeenCalledWith('thread-a')
    expect(root.textContent).toContain('GitHub items (2)')
    const [r1, r2] = rows(root)
    expect(r1.textContent).toBe('▸#7acme/appdraft')
    expect(r1.querySelector('[data-testid="item-state"]')?.textContent).toBe('draft')
    expect(r1.querySelector('a, select')).toBeNull()

    expand(r1)
    expect(r1.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true')
    expect(r1.textContent).toContain('PR: Fix the login loop')
    expect(r1.textContent).toContain('CI failing · Changes requested · Watching: ci, reviews')
    expect(r1.querySelector('a')?.getAttribute('href')).toBe('https://github.com/acme/app/pull/7')
    // The move picker offers the other threads only.
    const options = [...r1.querySelectorAll('option')].map((o) => o.textContent)
    expect(options).toEqual(['Move to thread…', 'Release'])
    expect(r2.querySelector('a')).toBeNull()

    expand(r2)
    expect(r2.textContent).toContain('Issue: Crash on start')
    expect(r2.textContent).toContain('Not watched')
    expand(r1)
    expect(r1.querySelector('a')).toBeNull()
  })

  it('says so when the thread owns nothing', async () => {
    const { root } = mount(fakeApi([]))
    await flush()
    expect(root.textContent).toContain('GitHub items (0)')
    expect(root.textContent).toContain('This thread owns no open PRs or issues.')
  })

  it('Add takes the typed item and shows the refusal reason inline', async () => {
    const api = fakeApi([pr])
    const { root } = mount(api)
    await flush()
    const input = root.querySelector('input[aria-label="Add a GitHub item"]') as HTMLInputElement
    const form = root.querySelector('form')!

    input.value = 'evil/repo#1'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(api.add).toHaveBeenCalledWith('thread-a', 'evil/repo#1')
    expect(root.querySelector('[role="alert"]')?.textContent).toMatch(/author not in forge\.trustedAuthors/)
    expect(input.value).toBe('evil/repo#1')

    input.value = ' acme/app#99 '
    input.dispatchEvent(new Event('input', { bubbles: true }))
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(api.add).toHaveBeenLastCalledWith('thread-a', 'acme/app#99')
    expect(root.querySelector('[role="alert"]')).toBeNull()
    expect(rows(root)).toHaveLength(2)
    expect(input.value).toBe('')
  })

  it('Move to thread… and Release call the API for that item', async () => {
    const api = fakeApi([pr, issue])
    const { root } = mount(api)
    await flush()
    expand(rows(root)[0])
    const select = rows(root)[0].querySelector('select') as HTMLSelectElement
    select.value = 'thread-b'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(api.move).toHaveBeenCalledWith('thread-a', 'task://p7', 'thread-b')
    expect(rows(root)).toHaveLength(1)

    expand(rows(root)[0])
    const release = [...rows(root)[0].querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Release')!
    release.click()
    await flush()
    expect(api.release).toHaveBeenCalledWith('thread-a', 'task://i12')
    expect(rows(root)).toHaveLength(0)
  })

  it('reloads on a task event and when the thread changes', async () => {
    const api = fakeApi([pr])
    const { root, fire, setId, events } = mount(api)
    await flush()
    expect(events).toHaveBeenCalledTimes(1)
    expand(rows(root)[0])
    api.set([{ ...pr }, issue])
    fire()
    await flush()
    expect(rows(root)).toHaveLength(2)
    // An open row stays open across the reload.
    expect(rows(root)[0].querySelector('a')).not.toBeNull()
    setId('thread-b')
    await flush()
    expect(api.list).toHaveBeenLastCalledWith('thread-b')
  })

  it('itemStatus leaves out what the provider does not know', () => {
    expect(itemStatus({ ...pr, checks: 'unknown', review: 'unknown', events: [] })).toBe('Not watched')
    expect(itemStatus({ ...pr, checks: 'passing', review: 'approved', events: ['state'] })).toBe(
      'CI passing · Approved · Watching: state'
    )
  })
})
