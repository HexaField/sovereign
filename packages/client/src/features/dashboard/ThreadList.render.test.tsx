// @vitest-environment jsdom
// The dashboard thread list mounted in a live DOM (jsdom, Solid's browser build),
// fed through the real WebSocket store: each row's live state, preview and age.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'

/** The server's end of the app's one WebSocket. */
const server = vi.hoisted(() => {
  const sockets: ServerSocket[] = []
  class ServerSocket {
    readyState = 1
    onopen: ((ev: unknown) => void) | null = null
    onclose: ((ev: unknown) => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onerror: ((ev: unknown) => void) | null = null
    constructor() {
      sockets.push(this)
    }
    send() {}
    close() {}
  }
  vi.stubGlobal('WebSocket', ServerSocket)
  return {
    send(type: string, payload: Record<string, unknown>) {
      sockets[0].onmessage!({ data: JSON.stringify({ type, payload }) })
    },
    threadUpdated(threadId: string, patch: Record<string, unknown>) {
      sockets[0].onmessage!({
        data: JSON.stringify({ type: 'thread.updated', payload: { threadId, patch } })
      })
    },
    reconnect() {
      sockets[0].onopen!({})
    }
  }
})

import ThreadList from './ThreadList.js'
import { isFolderOpen, setFolderOpen, setFolders, setThreadKey } from '../threads/store.js'

const T0 = 1_800_000_000_000

interface Row {
  id: string
  label: string
  agentStatus: string
  runningSubagents: number
  lastActivity: number
  archived: boolean
  presence?: string
  unreadCount?: number
  folderId?: string
}

const row = (id: string, over: Partial<Row> = {}): Row => ({
  id,
  label: `Thread ${id}`,
  agentStatus: 'idle',
  runningSubagents: 0,
  lastActivity: T0,
  archived: false,
  ...over
})

let rows: Row[] = []
let messages: Record<string, string> = {}
let previewReads: string[] = []
let onArchive: ((id: string) => void) | undefined
let dispose: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers({ now: T0 })
  rows = []
  messages = {}
  previewReads = []
  onArchive = undefined
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const path = new URL(input, 'http://localhost').pathname
    if (init?.method === 'DELETE') onArchive?.(path.split('/').pop()!)
    const preview = path.match(/^\/api\/threads\/([^/]+)\/preview$/)
    if (preview) previewReads.push(preview[1])
    const body = preview
      ? { lastMessage: messages[preview[1]] ?? null }
      : path === '/api/threads'
        ? { threads: rows.map((r) => ({ ...r })) }
        : { membranes: [] }
    return { ok: true, json: async () => body }
  })
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  vi.useRealTimers()
})

async function mount() {
  const root = document.body.appendChild(document.createElement('div'))
  dispose = render(() => <ThreadList />, root)
  await vi.advanceTimersByTimeAsync(0)
}

const rowOf = (id: string) => document.querySelector(`[data-thread-row="${id}"]`)!
const workingOf = (id: string) => rowOf(id).querySelector('[data-thread-working]')?.textContent
const subagentsOf = (id: string) => rowOf(id).querySelector('[data-thread-subagents]')?.textContent
const previewOf = (id: string) => rowOf(id).querySelector('[data-thread-preview]')?.textContent
const unreadOf = (id: string) => rowOf(id).querySelector('[data-thread-unread]')
const order = () => [...document.querySelectorAll('[data-thread-row]')].map((el) => el.getAttribute('data-thread-row'))

describe('ThreadList live state', () => {
  it('shows which thread is working and how many agents each one runs, as the server says', async () => {
    rows = [row('a'), row('b', { agentStatus: 'working', runningSubagents: 2 })]
    await mount()
    expect([workingOf('a'), subagentsOf('a')]).toEqual([undefined, undefined])
    expect([workingOf('b'), subagentsOf('b')]).toEqual(['Working', '2 agents'])

    server.threadUpdated('a', { agentStatus: 'working' })
    server.threadUpdated('b', { runningSubagents: 1 })
    expect(workingOf('a')).toBe('Working')
    expect(subagentsOf('b')).toBe('1 agent')

    // A thread whose own agent is idle can still have agents running.
    server.threadUpdated('b', { agentStatus: 'idle' })
    expect([workingOf('b'), subagentsOf('b')]).toEqual([undefined, '1 agent'])
    server.threadUpdated('b', { runningSubagents: 0 })
    expect(subagentsOf('b')).toBeUndefined()
  })

  it('ages each row from the server lastActivity, on a clock tick, newest first', async () => {
    rows = [row('a', { lastActivity: T0 - 3600_000 }), row('b')]
    await mount()
    expect(order()).toEqual(['b', 'a'])
    expect(rowOf('b').textContent).toContain('now')

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(rowOf('b').textContent).toContain('5m')
    expect(rowOf('a').textContent).toContain('1h')

    server.threadUpdated('a', { lastActivity: Date.now() })
    expect(order()).toEqual(['a', 'b'])
    expect(rowOf('a').textContent).toContain('now')
  })
})

describe('ThreadList unread dot', () => {
  it('turns the status dot blue on only the threads the server counts unread replies for', async () => {
    rows = [row('a', { unreadCount: 2 }), row('b', { unreadCount: 0 }), row('c')]
    await mount()
    expect([unreadOf('b'), unreadOf('c')]).toEqual([null, null])
    const dot = unreadOf('a') as HTMLElement
    expect(dot.getAttribute('role')).toBe('img')
    expect(dot.getAttribute('aria-label')).toBe('Unread messages')
    expect(dot.title).toBe('Unread messages')
    expect(dot.style.background).toBe('rgb(59, 130, 246)')
    // One dot per row: the unread mark is the status dot itself.
    expect(rowOf('a').querySelectorAll('.rounded-full').length).toBe(
      rowOf('c').querySelectorAll('.rounded-full').length
    )
  })

  it('shows working (green) over unread', async () => {
    rows = [row('a', { unreadCount: 1, agentStatus: 'working' })]
    await mount()
    expect(unreadOf('a')).toBeNull()
    server.threadUpdated('a', { agentStatus: 'idle' })
    expect(unreadOf('a')).not.toBeNull()
  })

  it('appears and goes as thread.updated changes the count', async () => {
    rows = [row('a')]
    await mount()
    expect(unreadOf('a')).toBeNull()
    server.threadUpdated('a', { unreadCount: 1 })
    expect(unreadOf('a')).not.toBeNull()
    server.threadUpdated('a', { unreadCount: 0 })
    expect(unreadOf('a')).toBeNull()
  })
})

describe('ThreadList folders', () => {
  const dogs = { id: 'f1', name: 'Dogs', createdAt: 1 }
  const folderRow = () => document.querySelector('[data-testid="thread-folder"]') as HTMLElement
  const toggle = () => folderRow().querySelector('button[aria-expanded]') as HTMLButtonElement
  const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  const byText = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!

  beforeEach(() => {
    setFolderOpen('f1', false)
    setFolders([dogs])
    setThreadKey('')
  })
  afterEach(() => setFolders([]))

  it('a closed folder shows that a chat inside is working or unread; an open one leaves that to the rows', async () => {
    rows = [row('a', { folderId: 'f1' }), row('b', { folderId: 'f1' })]
    await mount()
    const dot = () => folderRow().querySelector('.rounded-full') as HTMLElement | null
    expect(dot()).toBeNull()
    server.threadUpdated('a', { unreadCount: 1 })
    expect(dot()?.getAttribute('aria-label')).toBe('Unread messages')
    server.threadUpdated('b', { agentStatus: 'working' })
    expect(dot()?.title).toBe('Working')
    click(toggle())
    // Open: the folder row itself has no dot, each chat has its own.
    expect(toggle().querySelector('.rounded-full')).toBeNull()
    expect(unreadOf('a')).not.toBeNull()
  })

  it('marks the closed folder that holds the open chat', async () => {
    rows = [row('a', { folderId: 'f1' })]
    await mount()
    expect(folderRow().querySelector('[data-folder-current]')).toBeNull()
    setThreadKey('a')
    expect(folderRow().querySelector('[data-folder-current]')?.textContent).toBe('Dogs')
  })

  it('never calls a folder empty before deleting it: another workspace may have chats in it', async () => {
    rows = []
    await mount()
    click(folderRow().querySelector('[aria-label="Folder actions"]')!)
    click(byText('Delete folder'))
    const menu = document.querySelector('[data-testid="folder-actions-menu"]')!
    expect(menu.textContent).toContain('no chat is deleted')
    expect(menu.textContent).not.toContain('empty')
  })

  it('a search opens the matching folder, and a click then does not change what is saved', async () => {
    rows = [row('a', { folderId: 'f1' })]
    await mount()
    const search = document.querySelector('input[placeholder="Search threads..."]') as HTMLInputElement
    search.value = 'dogs'
    search.dispatchEvent(new InputEvent('input', { bubbles: true }))
    expect(order()).toEqual(['a'])
    click(toggle())
    expect(isFolderOpen('f1')).toBe(false)
    expect(order()).toEqual(['a'])
  })
})

describe('ThreadList previews', () => {
  it('reads a thread preview again when a turn lands, once for a burst of updates', async () => {
    rows = [row('a'), row('b')]
    messages = { a: 'first reply', b: 'other thread' }
    await mount()
    expect(previewOf('a')).toBe('first reply')
    previewReads = []

    messages.a = 'second reply'
    server.threadUpdated('a', { agentStatus: 'working' })
    server.threadUpdated('a', { lastActivity: T0 + 1000 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(previewOf('a')).toBe('second reply')
    expect(previewReads).toEqual(['a'])

    messages.a = 'final reply'
    server.threadUpdated('a', { agentStatus: 'idle' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(previewOf('a')).toBe('final reply')
  })

  it('leaves previews alone for updates that bring no new message', async () => {
    rows = [row('a')]
    await mount()
    previewReads = []
    server.threadUpdated('a', { label: 'Renamed' })
    server.threadUpdated('a', { runningSubagents: 1 })
    server.threadUpdated('a', { unreadCount: 1 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(rowOf('a').textContent).toContain('Renamed')
    expect(previewReads).toEqual([])
  })

  it('reads threads and previews again after the socket reconnects', async () => {
    rows = [row('a', { agentStatus: 'working', runningSubagents: 1 })]
    messages = { a: 'before the restart' }
    await mount()
    expect(workingOf('a')).toBe('Working')

    // The server restarted: no update ever said the turn ended.
    rows = [row('a')]
    messages = { a: 'after the restart' }
    server.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect([workingOf('a'), subagentsOf('a')]).toEqual([undefined, undefined])
    expect(previewOf('a')).toBe('after the restart')
  })
})

describe('ThreadList archive', () => {
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="thread-actions-menu"] button')]
  const press = async (label: string) => {
    buttons()
      .find((b) => b.textContent === label)!
      .click()
    await vi.advanceTimersByTimeAsync(0)
  }

  it('shows the new main thread after the main thread is archived', async () => {
    rows = [row('gw', { presence: 'gateway' }), row('work')]
    await mount()
    // The server announces both changes while the confirmation is still open.
    onArchive = (id) => {
      rows = [row('work'), row('gw2', { presence: 'gateway' })]
      server.send('thread.created', { thread: { ...rows[1] } })
      server.send('thread.deleted', { threadId: id })
    }
    rowOf('gw').querySelector<HTMLButtonElement>('[data-thread-actions-button]')!.click()
    await press('Archive')
    await press('Archive')
    expect(order().sort()).toEqual(['gw2', 'work'])
  })
})

describe('ThreadList drag grip', () => {
  const menu = () => document.querySelector('[data-testid="thread-actions-menu"]')
  const hold = (el: Element) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))

  it('opens no menu for a finger that rests on the grip; a rest on the row still does', async () => {
    rows = [row('a')]
    await mount()
    hold(rowOf('a').querySelector('[data-drag-grip]')!)
    expect(menu()).toBeNull()
    hold(rowOf('a'))
    expect(menu()).not.toBeNull()
  })
})
