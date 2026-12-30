/**
 * Open files: they belong to the thread (`open-files.ts`), and the file panel's one loaded file follows the
 * thread's list without ever dropping unsaved edits (`panels/files/open-tabs.ts`).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import {
  NO_FILES,
  createThreadFiles,
  movedPath,
  withClosed,
  withMoved,
  withOpened,
  withRemoved,
  withRenamed,
  type OpenFiles,
  type OpenFilesApi
} from './open-files.js'
import { createFileSession } from './panels/files/session.js'
import { createOpenTabs, drawerAfterOpen } from './panels/files/open-tabs.js'

const files = (active: string | null, ...paths: string[]): OpenFiles => ({ paths, active })

/** Let every settled promise run its continuations. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** The server's side of open files, held in memory. Reads and writes can be held and released by hand. */
function fakeServer(initial: Record<string, OpenFiles> = {}) {
  const stored = new Map(Object.entries(initial))
  const writes: Array<{ id: string; files: OpenFiles }> = []
  const held: Array<() => void> = []
  const server = {
    stored,
    writes,
    holdReads: false,
    holdWrites: false,
    refuse: false,
    unreachable: false,
    /** Answer the oldest held request. */
    async release() {
      held.shift()!()
      await settle()
    },
    api: {
      async read(id) {
        const answer = stored.get(id) ?? NO_FILES
        if (server.holdReads) await new Promise<void>((resolve) => held.push(resolve))
        if (server.unreachable) throw new Error('offline')
        return answer
      },
      async write(id, next) {
        writes.push({ id, files: next })
        if (server.holdWrites) await new Promise<void>((resolve) => held.push(resolve))
        if (server.unreachable) throw new Error('offline')
        if (server.refuse) return null
        stored.set(id, next)
        return next
      }
    } satisfies OpenFilesApi
  }
  return server
}

describe('open files: the changes to a list', () => {
  it('opening adds a file at the end once and shows it', () => {
    const one = withOpened(NO_FILES, '/r/a.ts')
    expect(one).toEqual(files('/r/a.ts', '/r/a.ts'))
    const two = withOpened(one, '/r/b.ts')
    expect(two).toEqual(files('/r/b.ts', '/r/a.ts', '/r/b.ts'))
    expect(withOpened(two, '/r/a.ts')).toEqual(files('/r/a.ts', '/r/a.ts', '/r/b.ts'))
  })

  it('closing the shown file shows the last one left; closing another keeps the shown one', () => {
    const three = files('/r/b.ts', '/r/a.ts', '/r/b.ts', '/r/c.ts')
    expect(withClosed(three, '/r/b.ts')).toEqual(files('/r/c.ts', '/r/a.ts', '/r/c.ts'))
    expect(withClosed(three, '/r/a.ts')).toEqual(files('/r/b.ts', '/r/b.ts', '/r/c.ts'))
    expect(withClosed(files('/r/a.ts', '/r/a.ts'), '/r/a.ts')).toEqual(NO_FILES)
    expect(withClosed(three, '/r/none.ts')).toBe(three)
  })
})

describe('open files: moving a tab', () => {
  const abc = files('/r/b.ts', '/r/a.ts', '/r/b.ts', '/r/c.ts')

  it('puts a file before another, or at the end, and keeps the shown file', () => {
    expect(withMoved(abc, '/r/c.ts', '/r/a.ts')).toEqual(files('/r/b.ts', '/r/c.ts', '/r/a.ts', '/r/b.ts'))
    expect(withMoved(abc, '/r/a.ts', null)).toEqual(files('/r/b.ts', '/r/b.ts', '/r/c.ts', '/r/a.ts'))
    expect(withMoved(abc, '/r/b.ts', '/r/a.ts').paths).toEqual(['/r/b.ts', '/r/a.ts', '/r/c.ts'])
  })

  it('changes nothing for a path or a target the list lacks, or a move onto itself', () => {
    expect(withMoved(abc, '/r/x.ts', '/r/a.ts')).toBe(abc)
    expect(withMoved(abc, '/r/a.ts', '/r/x.ts')).toBe(abc)
    expect(withMoved(abc, '/r/a.ts', '/r/a.ts')).toBe(abc)
  })

  it('is saved on the thread in the new order', async () => {
    const server = fakeServer({ t1: abc })
    const store = createThreadFiles(server.api)
    await store.load('t1')
    store.change('t1', (f) => withMoved(f, '/r/c.ts', '/r/a.ts'))
    expect(store.view('t1').paths).toEqual(['/r/c.ts', '/r/a.ts', '/r/b.ts'])
    await settle()
    expect(server.stored.get('t1')).toEqual(files('/r/b.ts', '/r/c.ts', '/r/a.ts', '/r/b.ts'))
  })
})

describe('open files: an entry renamed or deleted in the tree', () => {
  it('a path at or under a moved entry moves with it; others do not', () => {
    expect(movedPath('/r/src/a.ts', '/r/src', '/r/lib')).toBe('/r/lib/a.ts')
    expect(movedPath('/r/src', '/r/src', '/r/lib')).toBe('/r/lib')
    expect(movedPath('/r/srcs/a.ts', '/r/src', '/r/lib')).toBeNull()
  })

  it('a rename moves every open file in it, the shown one too, keeping the order', () => {
    const open = files('/r/src/b.ts', '/r/src/a.ts', '/r/x.ts', '/r/src/b.ts')
    expect(withRenamed(open, '/r/src', '/r/lib')).toEqual(files('/r/lib/b.ts', '/r/lib/a.ts', '/r/x.ts', '/r/lib/b.ts'))
    expect(withRenamed(open, '/r/x.ts', '/r/y.ts')).toEqual(
      files('/r/src/b.ts', '/r/src/a.ts', '/r/y.ts', '/r/src/b.ts')
    )
    expect(withRenamed(open, '/r/none', '/r/n2')).toBe(open)
  })

  it('a delete closes every open file in it; the shown one gives way to the last left', () => {
    const open = files('/r/src/b.ts', '/r/x.ts', '/r/src/a.ts', '/r/src/b.ts')
    expect(withRemoved(open, '/r/src')).toEqual(files('/r/x.ts', '/r/x.ts'))
    expect(withRemoved(open, '/r/x.ts')).toEqual(files('/r/src/b.ts', '/r/src/a.ts', '/r/src/b.ts'))
    expect(withRemoved(open, '/r/sr')).toBe(open)
  })
})

describe('file drawer: after a file opens', () => {
  it('stays as it was on a desktop, so several files can be opened', () => {
    expect(drawerAfterOpen(true, true)).toBe(true)
    expect(drawerAfterOpen(true, false)).toBe(false)
  })

  it('closes on a phone, where it covers the tabs and the file', () => {
    expect(drawerAfterOpen(false, true)).toBe(false)
  })
})

describe('open files: kept on the thread', () => {
  it('a change shows at once, before the server has it', async () => {
    const server = fakeServer({ t1: files('/r/a.ts', '/r/a.ts') })
    const store = createThreadFiles(server.api)
    await store.load('t1')
    server.holdWrites = true
    store.change('t1', (f) => withOpened(f, '/r/b.ts'))
    expect(store.view('t1')).toEqual(files('/r/b.ts', '/r/a.ts', '/r/b.ts'))
    expect(server.stored.get('t1')).toEqual(files('/r/a.ts', '/r/a.ts'))
    await server.release()
    expect(server.stored.get('t1')).toEqual(files('/r/b.ts', '/r/a.ts', '/r/b.ts'))
  })

  it('reads a thread it has not heard from before writing, so the stored list is not replaced', async () => {
    const server = fakeServer({ t1: files('/r/a.ts', '/r/a.ts') })
    const store = createThreadFiles(server.api)
    store.change('t1', (f) => withOpened(f, '/r/b.ts'))
    await settle()
    expect(server.writes).toEqual([{ id: 't1', files: files('/r/b.ts', '/r/a.ts', '/r/b.ts') }])
  })

  it('writes one request at a time, each holding every change before it', async () => {
    const server = fakeServer()
    const store = createThreadFiles(server.api)
    await store.load('t1')
    server.holdWrites = true
    store.change('t1', (f) => withOpened(f, '/r/a.ts'))
    store.change('t1', (f) => withOpened(f, '/r/b.ts'))
    await settle()
    expect(server.writes).toHaveLength(1)
    await server.release()
    expect(server.writes).toHaveLength(2)
    await server.release()
    expect(server.stored.get('t1')).toEqual(files('/r/b.ts', '/r/a.ts', '/r/b.ts'))
    expect(store.view('t1')).toEqual(files('/r/b.ts', '/r/a.ts', '/r/b.ts'))
  })

  it('writes nothing for a change that changes nothing', async () => {
    const server = fakeServer({ t1: files('/r/a.ts', '/r/a.ts') })
    const store = createThreadFiles(server.api)
    await store.load('t1')
    store.change('t1', (f) => withOpened(f, '/r/a.ts'))
    await settle()
    expect(server.writes).toEqual([])
  })

  it('shows a list changed on another device, and an emptied one', async () => {
    const store = createThreadFiles(fakeServer().api)
    await store.load('t1')
    store.receive('t1', files('/r/c.ts', '/r/c.ts'))
    expect(store.view('t1')).toEqual(files('/r/c.ts', '/r/c.ts'))
    store.receive('t1', null)
    expect(store.view('t1')).toEqual(NO_FILES)
  })

  it('applies a change still waiting here on top of a list from another device', async () => {
    const server = fakeServer()
    const store = createThreadFiles(server.api)
    await store.load('t1')
    server.unreachable = true
    store.change('t1', (f) => withOpened(f, '/r/mine.ts'))
    await settle()
    server.unreachable = false
    server.holdWrites = true
    store.receive('t1', files('/r/theirs.ts', '/r/theirs.ts'))
    expect(store.view('t1')).toEqual(files('/r/mine.ts', '/r/theirs.ts', '/r/mine.ts'))
    await server.release()
    expect(server.stored.get('t1')).toEqual(files('/r/mine.ts', '/r/theirs.ts', '/r/mine.ts'))
  })

  it('keeps a newer list announced while its own write was out', async () => {
    const server = fakeServer()
    const store = createThreadFiles(server.api)
    await store.load('t1')
    server.holdWrites = true
    store.change('t1', (f) => withOpened(f, '/r/a.ts'))
    await settle()
    // The write's own announcement, then another device's change, both ahead of the write's answer.
    store.receive('t1', files('/r/a.ts', '/r/a.ts'))
    store.receive('t1', files('/r/b.ts', '/r/a.ts', '/r/b.ts'))
    await server.release()
    expect(store.view('t1')).toEqual(files('/r/b.ts', '/r/a.ts', '/r/b.ts'))
    expect(server.writes).toHaveLength(1)
  })

  it('drops a change the server refuses and shows what the server has', async () => {
    const server = fakeServer({ t1: files('/r/a.ts', '/r/a.ts') })
    const store = createThreadFiles(server.api)
    await store.load('t1')
    server.refuse = true
    store.change('t1', (f) => withOpened(f, '/r/b.ts'))
    await settle()
    expect(store.view('t1')).toEqual(files('/r/a.ts', '/r/a.ts'))
    expect(server.writes).toHaveLength(1)
  })

  it('keeps a change while the server is unreachable and writes it after a reconnect', async () => {
    const server = fakeServer()
    const store = createThreadFiles(server.api)
    await store.load('t1')
    server.unreachable = true
    store.change('t1', (f) => withOpened(f, '/r/a.ts'))
    await settle()
    expect(store.view('t1')).toEqual(files('/r/a.ts', '/r/a.ts'))
    server.unreachable = false
    await store.resync('t1')
    expect(server.stored.get('t1')).toEqual(files('/r/a.ts', '/r/a.ts'))
  })

  it('after a reconnect reads the shown thread again and forgets the others', async () => {
    const server = fakeServer({ t1: files('/r/a.ts', '/r/a.ts'), t2: files('/r/b.ts', '/r/b.ts') })
    const store = createThreadFiles(server.api)
    await store.load('t1')
    await store.load('t2')
    // Changes whose announcements this page missed.
    server.stored.set('t1', files('/r/c.ts', '/r/c.ts'))
    server.stored.set('t2', files('/r/d.ts', '/r/d.ts'))
    await store.resync('t1')
    expect(store.view('t1')).toEqual(files('/r/c.ts', '/r/c.ts'))
    expect(store.view('t2')).toEqual(NO_FILES)
    await store.load('t2')
    expect(store.view('t2')).toEqual(files('/r/d.ts', '/r/d.ts'))
  })

  it('a slow read does not undo news that arrived meanwhile', async () => {
    const server = fakeServer({ t1: files('/r/old.ts', '/r/old.ts') })
    const store = createThreadFiles(server.api)
    server.holdReads = true
    const loading = store.load('t1')
    store.receive('t1', files('/r/new.ts', '/r/new.ts'))
    await server.release()
    await loading
    expect(store.view('t1')).toEqual(files('/r/new.ts', '/r/new.ts'))
  })

  it('keeps the list of no thread on this page only', async () => {
    const server = fakeServer()
    const read = vi.spyOn(server.api, 'read')
    const store = createThreadFiles(server.api)
    store.change('', (f) => withOpened(f, '/r/a.ts'))
    await store.load('')
    await store.resync('')
    expect(store.view('')).toEqual(files('/r/a.ts', '/r/a.ts'))
    expect(read).not.toHaveBeenCalled()
    expect(server.writes).toEqual([])
  })
})

/** The file panel's two halves: a real session over made-up files, and a thread's real open-file store. */
function panel(initial: Record<string, OpenFiles> = {}) {
  const server = fakeServer(initial)
  const store = createThreadFiles(server.api)
  let thread = 't1'
  const confirmDiscard = vi.fn(() => true)
  const read = vi.fn(async (path: string) => {
    if (path.endsWith('gone.ts')) throw new Error('Failed to load file: Not Found')
    return { path, content: `content of ${path}`, size: 1, binary: false }
  })
  const session = createFileSession({ read, write: async () => {}, confirmDiscard })
  const tabs = createOpenTabs(session, {
    files: () => store.view(thread),
    open: (path) => store.change(thread, (f) => withOpened(f, path)),
    close: (path) => store.change(thread, (f) => withClosed(f, path))
  })
  return {
    server,
    store,
    session,
    tabs,
    read,
    confirmDiscard,
    /** What the panel does when the thread or its shown file changes. */
    async follow() {
      tabs.follow()
      await settle()
    },
    async switchThread(id: string) {
      thread = id
      await store.load(id)
      tabs.follow()
      await settle()
    }
  }
}

describe('file panel: following the thread', () => {
  it('shows the thread’s shown file, and the one another device switches to', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts', '/r/b.ts') })
    await p.switchThread('t1')
    expect(p.session.path()).toBe('/r/a.ts')
    p.store.receive('t1', files('/r/b.ts', '/r/a.ts', '/r/b.ts'))
    await p.follow()
    expect(p.session.path()).toBe('/r/b.ts')
    expect(p.session.draft()).toBe('content of /r/b.ts')
    p.store.receive('t1', null)
    await p.follow()
    expect(p.session.path()).toBeNull()
    expect(p.tabs.paths()).toEqual([])
  })

  it('does not read a file again that it already shows', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts') })
    await p.switchThread('t1')
    p.store.receive('t1', files('/r/a.ts', '/r/a.ts', '/r/b.ts'))
    await p.follow()
    expect(p.read).toHaveBeenCalledTimes(1)
  })

  it('swaps the files with the thread', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts'), t2: files('/r/c.ts', '/r/b.ts', '/r/c.ts') })
    await p.switchThread('t1')
    expect(p.tabs.paths()).toEqual(['/r/a.ts'])
    await p.switchThread('t2')
    expect(p.tabs.paths()).toEqual(['/r/b.ts', '/r/c.ts'])
    expect(p.session.path()).toBe('/r/c.ts')
    await p.switchThread('t3')
    expect(p.tabs.paths()).toEqual([])
    expect(p.session.path()).toBeNull()
    expect(p.server.writes).toEqual([])
  })

  it('keeps unsaved edits on screen when another device switches or closes the file', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts') })
    await p.switchThread('t1')
    p.session.edit('my work')
    p.store.receive('t1', files('/r/b.ts', '/r/b.ts'))
    await p.follow()
    expect(p.session.path()).toBe('/r/a.ts')
    expect(p.session.draft()).toBe('my work')
    // The held file keeps a tab, after the thread's own.
    expect(p.tabs.paths()).toEqual(['/r/b.ts', '/r/a.ts'])
    expect(p.confirmDiscard).not.toHaveBeenCalled()
  })

  it('keeps unsaved edits across a thread switch, and the other thread’s list is untouched', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts'), t2: files('/r/b.ts', '/r/b.ts') })
    await p.switchThread('t1')
    p.session.edit('my work')
    await p.switchThread('t2')
    expect(p.session.draft()).toBe('my work')
    expect(p.tabs.paths()).toEqual(['/r/b.ts', '/r/a.ts'])
    await p.session.save()
    await p.switchThread('t1')
    expect(p.tabs.paths()).toEqual(['/r/a.ts'])
    expect(p.server.writes).toEqual([])
  })
})

describe('file panel: its own opens and closes', () => {
  it('opening and switching show the file and write the thread’s list', async () => {
    const p = panel()
    await p.switchThread('t1')
    expect(p.tabs.show('/r/a.ts')).toBe(true)
    await settle()
    expect(p.tabs.show('/r/b.ts')).toBe(true)
    await settle()
    expect(p.tabs.show('/r/a.ts')).toBe(true)
    await settle()
    expect(p.session.path()).toBe('/r/a.ts')
    expect(p.server.stored.get('t1')).toEqual(files('/r/a.ts', '/r/a.ts', '/r/b.ts'))
  })

  it('asks before another file replaces unsaved edits, and changes nothing when the user stays', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts') })
    await p.switchThread('t1')
    p.session.edit('my work')
    p.confirmDiscard.mockReturnValueOnce(false)
    expect(p.tabs.show('/r/b.ts')).toBe(false)
    await settle()
    expect(p.confirmDiscard).toHaveBeenCalledWith('/r/a.ts')
    expect(p.session.draft()).toBe('my work')
    expect(p.server.writes).toEqual([])
  })

  it('picking the file on screen keeps its edits without asking', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts') })
    await p.switchThread('t1')
    p.session.edit('my work')
    expect(p.tabs.show('/r/a.ts')).toBe(true)
    expect(p.session.draft()).toBe('my work')
    expect(p.confirmDiscard).not.toHaveBeenCalled()
  })

  it('picking a file whose read failed reads it again', async () => {
    const p = panel({ t1: files('/r/gone.ts', '/r/gone.ts') })
    await p.switchThread('t1')
    expect(p.session.error()).toContain('Not Found')
    p.tabs.show('/r/gone.ts')
    expect(p.read).toHaveBeenCalledTimes(2)
  })

  it('closing the shown file moves to the last one left; closing another leaves it', async () => {
    const p = panel({ t1: files('/r/c.ts', '/r/a.ts', '/r/b.ts', '/r/c.ts') })
    await p.switchThread('t1')
    p.tabs.close('/r/a.ts')
    await settle()
    expect(p.session.path()).toBe('/r/c.ts')
    p.tabs.close('/r/c.ts')
    await settle()
    expect(p.session.path()).toBe('/r/b.ts')
    expect(p.server.stored.get('t1')).toEqual(files('/r/b.ts', '/r/b.ts'))
  })

  it('asks before closing a file with unsaved edits', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts') })
    await p.switchThread('t1')
    p.session.edit('my work')
    p.confirmDiscard.mockReturnValueOnce(false)
    p.tabs.close('/r/a.ts')
    expect(p.session.draft()).toBe('my work')
    expect(p.server.writes).toEqual([])
    p.tabs.close('/r/a.ts')
    await settle()
    expect(p.session.path()).toBeNull()
    expect(p.server.stored.get('t1')).toEqual(NO_FILES)
  })

  it('closing the held tab of another thread’s file writes nothing and shows this thread’s file', async () => {
    const p = panel({ t1: files('/r/a.ts', '/r/a.ts'), t2: files('/r/b.ts', '/r/b.ts') })
    await p.switchThread('t1')
    p.session.edit('my work')
    await p.switchThread('t2')
    p.tabs.close('/r/a.ts')
    await settle()
    expect(p.session.path()).toBe('/r/b.ts')
    expect(p.tabs.paths()).toEqual(['/r/b.ts'])
    expect(p.server.writes).toEqual([])
  })
})

// The page's own store: the real HTTP calls against a stubbed fetch. Each test gets fresh modules.

/** A fetch that answers the thread and browse routes. Returns the PATCH bodies it received. */
function stubThreadRoutes(initial: Record<string, OpenFiles>) {
  const stored = new Map(Object.entries(initial))
  const patches: Array<{ url: string; body: unknown }> = []
  const requests: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      requests.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === '/api/files/browse') return Response.json({ path: '/home/alex', entries: [] })
      const id = decodeURIComponent(url.replace('/api/threads/', ''))
      if (init?.method === 'PATCH') {
        const body = JSON.parse(init.body as string) as { openFiles: OpenFiles }
        patches.push({ url, body })
        stored.set(id, body.openFiles)
      }
      return Response.json({ thread: { id, openFiles: stored.get(id) } })
    })
  )
  return { patches, requests }
}

async function page() {
  vi.resetModules()
  const open = await import('./open-files.js')
  const { setThreadKey } = await import('../threads/store.js')
  return { ...open, setThreadKey }
}

describe('open files of the active thread', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('opening, switching and closing PATCH the thread with its new list', async () => {
    const server = stubThreadRoutes({ 'a b': files('/r/x.ts', '/r/x.ts') })
    const p = await page()
    p.setThreadKey('a b')
    p.openFile('/r/y.ts')
    await vi.waitFor(() => expect(server.patches).toHaveLength(1))
    p.openFile('/r/x.ts')
    await vi.waitFor(() => expect(server.patches).toHaveLength(2))
    p.closeFile('/r/x.ts')
    await vi.waitFor(() => expect(server.patches).toHaveLength(3))
    expect(server.requests[0]).toBe('GET /api/threads/a%20b')
    expect(server.patches).toEqual([
      { url: '/api/threads/a%20b', body: { openFiles: files('/r/y.ts', '/r/x.ts', '/r/y.ts') } },
      { url: '/api/threads/a%20b', body: { openFiles: files('/r/x.ts', '/r/x.ts', '/r/y.ts') } },
      { url: '/api/threads/a%20b', body: { openFiles: files('/r/y.ts', '/r/y.ts') } }
    ])
    expect(p.openFiles()).toEqual(files('/r/y.ts', '/r/y.ts'))
  })

  it('follows the active thread', async () => {
    stubThreadRoutes({ t1: files('/r/a.ts', '/r/a.ts'), t2: files('/r/b.ts', '/r/b.ts') })
    const p = await page()
    p.setThreadKey('t1')
    await p.threadFiles.load('t1')
    expect(p.openFiles()).toEqual(files('/r/a.ts', '/r/a.ts'))
    p.setThreadKey('t2')
    await p.threadFiles.load('t2')
    expect(p.openFiles()).toEqual(files('/r/b.ts', '/r/b.ts'))
  })

  it('treats a 4xx as a refusal and a 5xx as unreachable', async () => {
    const p = await page()
    const answer = (status: number) =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{}', { status }))
      )
    answer(400)
    await expect(p.httpOpenFilesApi.write('t1', NO_FILES)).resolves.toBeNull()
    answer(404)
    await expect(p.httpOpenFilesApi.read('t1')).resolves.toBeNull()
    answer(500)
    await expect(p.httpOpenFilesApi.write('t1', NO_FILES)).rejects.toThrow('500')
    await expect(p.httpOpenFilesApi.read('t1')).rejects.toThrow('500')
  })

  it('stores absolute paths: ~/ is under the server’s home folder, a relative path is not opened', async () => {
    const server = stubThreadRoutes({})
    const p = await page()
    await expect(p.absolutePath('/r/a.ts')).resolves.toBe('/r/a.ts')
    await expect(p.absolutePath('~/notes/a.md')).resolves.toBe('/home/alex/notes/a.md')
    await expect(p.absolutePath('notes/a.md')).resolves.toBeNull()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    p.setThreadKey('t1')
    await p.openFromOutside('notes/a.md')
    expect(warn).toHaveBeenCalled()
    expect(server.patches).toEqual([])
  })

  it('an open from elsewhere goes to the mounted file panel, and to the thread without one', async () => {
    const server = stubThreadRoutes({})
    const p = await page()
    p.setThreadKey('t1')
    const panelOpens = vi.fn()
    const undo = p.takeOpens(panelOpens)
    await p.openFromOutside('~/a.md')
    expect(panelOpens).toHaveBeenCalledWith('/home/alex/a.md')
    expect(server.patches).toEqual([])
    undo()
    await p.openFromOutside('/r/b.ts')
    await vi.waitFor(() => expect(server.patches).toHaveLength(1))
    expect(server.patches[0].body).toEqual({ openFiles: files('/r/b.ts', '/r/b.ts') })
    expect(panelOpens).toHaveBeenCalledTimes(1)
  })

  it('follows thread.updated and reconnects over the socket, and drops the old per-tab storage', async () => {
    const session = new Map<string, string>(
      ['openTabs', 'activeTabId', 'lastOpenFilePath', 'mobileFileShowTree', 'expandedDirs'].map((k) => [
        `sovereign:file:${k}`,
        'x'
      ])
    )
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => void session.set(k, v),
      removeItem: (k: string) => void session.delete(k)
    })
    const server = stubThreadRoutes({ t1: files('/r/a.ts', '/r/a.ts') })
    const p = await page()
    p.setThreadKey('t1')
    const handlers = new Map<string, (msg: unknown) => void>()
    const ws = {
      connected: () => true,
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      on: (type: string, handler: (msg: any) => void) => {
        handlers.set(type, handler)
        return () => void handlers.delete(type)
      },
      onBinary: () => () => {},
      send: () => {},
      close: () => {}
    }
    const stop = p.initOpenFiles(ws)
    expect([...session.keys()]).toEqual(['sovereign:file:expandedDirs'])
    expect(ws.subscribe).toHaveBeenCalledWith(['threads'])

    const update = (message: unknown) => handlers.get('thread.updated')!(message)
    update({ type: 'thread.updated', threadId: 't1', patch: { openFiles: files('/r/b.ts', '/r/b.ts') } })
    expect(p.openFiles()).toEqual(files('/r/b.ts', '/r/b.ts'))
    update({ type: 'thread.updated', payload: { threadId: 't1', patch: { label: 'Renamed' } } })
    expect(p.openFiles()).toEqual(files('/r/b.ts', '/r/b.ts'))
    update({ type: 'thread.updated', payload: { threadId: 't1', patch: { openFiles: null } } })
    expect(p.openFiles()).toEqual(NO_FILES)

    handlers.get('ws.reconnected')!({ type: 'ws.reconnected' })
    await vi.waitFor(() => expect(p.openFiles()).toEqual(files('/r/a.ts', '/r/a.ts')))
    expect(server.patches).toEqual([])

    stop()
    expect(handlers.size).toBe(0)
    expect(ws.unsubscribe).toHaveBeenCalledWith(['threads'])
  })
})
