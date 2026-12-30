// Which files are open, per thread. The list lives on the thread (`ThreadInfo.openFiles`), so every device
// shows the same tabs. A change shows at once and is then written to the server; changes made elsewhere
// arrive as `thread.updated`.
//
// Plain signals and no effects, so it runs (and is tested) outside a component.

import { batch, createSignal } from 'solid-js'
import type { OpenFiles } from '@sovereign/core'
import { apiFetch } from '../../lib/api.js'
import type { WsStore } from '../../ws/ws-store.js'
import { threadKey } from '../threads/store.js'

export type { OpenFiles }

export const NO_FILES: OpenFiles = { paths: [], active: null }

/** `files` with `path` open and shown; a new file goes to the end. */
export function withOpened(files: OpenFiles, path: string): OpenFiles {
  return { paths: files.paths.includes(path) ? files.paths : [...files.paths, path], active: path }
}

/** `files` without `path`; closing the shown file shows the last one left. */
export function withClosed(files: OpenFiles, path: string): OpenFiles {
  if (!files.paths.includes(path)) return files
  const paths = files.paths.filter((p) => p !== path)
  return { paths, active: files.active === path ? (paths[paths.length - 1] ?? null) : files.active }
}

/**
 * `files` with `path` moved to just before `before` (to the end when `before` is null). The shown file stays.
 * Unchanged when either path is not in the list, or the move changes nothing.
 */
export function withMoved(files: OpenFiles, path: string, before: string | null): OpenFiles {
  if (path === before || !files.paths.includes(path)) return files
  if (before !== null && !files.paths.includes(before)) return files
  const rest = files.paths.filter((p) => p !== path)
  const at = before === null ? rest.length : rest.indexOf(before)
  return { ...files, paths: [...rest.slice(0, at), path, ...rest.slice(at)] }
}

/** `p` after the entry at `from` moved to `to`: itself or anything under it moves; null when `p` is elsewhere. */
export function movedPath(p: string, from: string, to: string): string | null {
  if (p === from) return to
  return p.startsWith(from + '/') ? to + p.slice(from.length) : null
}

/** `files` after the entry at `from` was renamed to `to`: every open file in it follows, in place. */
export function withRenamed(files: OpenFiles, from: string, to: string): OpenFiles {
  const move = (p: string) => movedPath(p, from, to) ?? p
  if (!files.paths.some((p) => move(p) !== p)) return files
  return { paths: files.paths.map(move), active: files.active && move(files.active) }
}

/** `files` after the entry at `path` was deleted: every open file in it closes. */
export function withRemoved(files: OpenFiles, path: string): OpenFiles {
  const gone = (p: string) => movedPath(p, path, path) !== null
  if (!files.paths.some(gone)) return files
  const paths = files.paths.filter((p) => !gone(p))
  const active = files.active && !gone(files.active) ? files.active : (paths[paths.length - 1] ?? null)
  return { paths, active }
}

const sameFiles = (a: OpenFiles, b: OpenFiles): boolean =>
  a.active === b.active && a.paths.length === b.paths.length && a.paths.every((p, i) => p === b.paths[i])

// ── The server ────────────────────────────────────────────────────────────

export interface OpenFilesApi {
  /** The thread's open files; null when there is no such thread. Throws when the server could not be asked. */
  read(threadId: string): Promise<OpenFiles | null>
  /** Store them: what the server kept, or null when it refuses. Throws when the server could not be asked. */
  write(threadId: string, files: OpenFiles): Promise<OpenFiles | null>
}

const threadUrl = (id: string) => `/api/threads/${encodeURIComponent(id)}`

const filesIn = async (res: Response): Promise<OpenFiles> =>
  ((await res.json()) as { thread?: { openFiles?: OpenFiles } }).thread?.openFiles ?? NO_FILES

export const httpOpenFilesApi: OpenFilesApi = {
  async read(id) {
    const res = await apiFetch(threadUrl(id))
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`thread: ${res.status}`)
    return filesIn(res)
  },
  async write(id, files) {
    const res = await apiFetch(threadUrl(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openFiles: files })
    })
    if (res.status >= 400 && res.status < 500) return null
    if (!res.ok) throw new Error(`thread: ${res.status}`)
    return filesIn(res)
  }
}

// ── The store ─────────────────────────────────────────────────────────────

type Change = (files: OpenFiles) => OpenFiles

interface Entry {
  /** The server's list as last heard; null until it has been. */
  saved: OpenFiles | null
  /** Changes made here that the server does not have yet, oldest first. */
  pending: Change[]
}

/** What a thread's requests need to know about each other; nothing renders from it. */
interface Requests {
  writing: boolean
  /** Lists the server announced while the current write was out. */
  heard: OpenFiles[]
  /** Counts changes to `saved`, so a slow read does not undo newer news. */
  version: number
  /** Counts reads: only the latest applies. */
  reads: number
}

const UNKNOWN: Entry = { saved: null, pending: [] }

/**
 * The open files of every thread this page has looked at. The thread id '' (no thread resolved yet) is kept
 * on this page only.
 */
export function createThreadFiles(api: OpenFilesApi) {
  const [entries, setEntries] = createSignal<Record<string, Entry>>({})
  const requests = new Map<string, Requests>()

  const requestsFor = (id: string): Requests => {
    let r = requests.get(id)
    if (!r) requests.set(id, (r = { writing: false, heard: [], version: 0, reads: 0 }))
    return r
  }
  const entry = (id: string): Entry => entries()[id] ?? UNKNOWN
  const patch = (id: string, change: Partial<Entry>) =>
    void setEntries((all) => ({ ...all, [id]: { ...(all[id] ?? UNKNOWN), ...change } }))
  const forget = (id: string) =>
    void setEntries((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== id)))
  const keep = (id: string, saved: OpenFiles) => {
    requestsFor(id).version++
    patch(id, { saved })
  }
  const done = (id: string) => patch(id, { pending: entry(id).pending.slice(1) })

  /** The thread's open files as this page shows them. */
  function view(id: string): OpenFiles {
    const { saved, pending } = entry(id)
    return pending.reduce((files, change) => change(files), saved ?? NO_FILES)
  }

  /** Write the waiting changes, one request at a time, each applied to the newest list heard. */
  async function flush(id: string): Promise<void> {
    const r = requestsFor(id)
    if (r.writing) return
    r.writing = true
    try {
      for (;;) {
        const {
          saved,
          pending: [change]
        } = entry(id)
        if (!saved || !change) return
        const next = change(saved)
        if (sameFiles(next, saved)) {
          done(id)
          continue
        }
        r.heard = []
        const kept = await api.write(id, next)
        if (!kept) {
          // Refused: drop the change and show what the server has.
          done(id)
          void load(id)
          return
        }
        batch(() => {
          // The write's own announcement can arrive before its answer, with a newer one behind it:
          // then the newest list heard stays.
          if (!r.heard.some((files) => sameFiles(files, kept))) keep(id, kept)
          done(id)
        })
      }
    } catch {
      // Unreachable: the changes wait for the next change, announcement or reconnect.
    } finally {
      r.writing = false
    }
  }

  /** Read the thread's list from the server, then write whatever waits. */
  async function load(id: string): Promise<void> {
    if (!id) return
    const r = requestsFor(id)
    const read = ++r.reads
    const version = r.version
    let files: OpenFiles | null
    try {
      files = await api.read(id)
    } catch {
      return
    }
    if (read === r.reads && version === r.version) {
      if (!files) return forget(id)
      keep(id, files)
    }
    await flush(id)
  }

  /** Change a thread's list: shown at once, then written. */
  function change(id: string, fn: Change): void {
    if (!id) return patch(id, { saved: fn(entry(id).saved ?? NO_FILES) })
    patch(id, { pending: [...entry(id).pending, fn] })
    // A thread never heard from is read first, so the write does not replace a list this page has not seen.
    void (entry(id).saved ? flush(id) : load(id))
  }

  /** The server announced a thread's list (changed here or on another device). */
  function receive(id: string, files: OpenFiles | null): void {
    const r = requestsFor(id)
    const heard = files ?? NO_FILES
    if (r.writing) r.heard.push(heard)
    keep(id, heard)
    void flush(id)
  }

  /** After a reconnect, announcements may have been missed. */
  async function resync(activeId: string): Promise<void> {
    const stale = Object.keys(entries()).filter((id) => id && id !== activeId)
    // A thread with nothing waiting is read again when it is next shown.
    for (const id of stale) if (!entry(id).pending.length) forget(id)
    const read = new Set([activeId, ...stale.filter((id) => entry(id).pending.length)])
    await Promise.all([...read].map(load))
  }

  return { view, change, load, receive, resync }
}

export type ThreadFiles = ReturnType<typeof createThreadFiles>

// ── This page ─────────────────────────────────────────────────────────────

export const threadFiles = createThreadFiles(httpOpenFilesApi)

/** The active thread's open files. */
export const openFiles = (): OpenFiles => threadFiles.view(threadKey())
export const openFile = (path: string): void => threadFiles.change(threadKey(), (f) => withOpened(f, path))
export const closeFile = (path: string): void => threadFiles.change(threadKey(), (f) => withClosed(f, path))
/** Drag a tab: `path` goes just before `before`, or to the end when `before` is null. */
export const moveFile = (path: string, before: string | null): void =>
  threadFiles.change(threadKey(), (f) => withMoved(f, path, before))

/** An entry was renamed in the tree: the active thread's open files in it follow. */
export const renameOpenFiles = (from: string, to: string): void =>
  threadFiles.change(threadKey(), (f) => withRenamed(f, from, to))
/** An entry was deleted in the tree: the active thread's open files in it close. */
export const closeOpenFilesUnder = (path: string): void => threadFiles.change(threadKey(), (f) => withRemoved(f, path))

/**
 * `path` as a thread stores it: absolute. A `~/…` path (as agents write them) is under the server's home
 * folder. Null for a relative path, or when the server cannot say where home is.
 */
export async function absolutePath(path: string): Promise<string | null> {
  if (path.startsWith('/')) return path
  if (!path.startsWith('~/')) return null
  try {
    // Browsing no particular folder answers with the home folder.
    const res = await apiFetch('/api/files/browse')
    if (!res.ok) return null
    return ((await res.json()) as { path: string }).path + path.slice(1)
  } catch {
    return null
  }
}

type Opener = (path: string) => void
const openers: Opener[] = []

/** A mounted file panel takes the opens from elsewhere, so it can ask about unsaved edits. Returns the undo. */
export function takeOpens(opener: Opener): () => void {
  openers.push(opener)
  return () => {
    const i = openers.lastIndexOf(opener)
    if (i >= 0) openers.splice(i, 1)
  }
}

/** Open a file asked for outside the file panel (a file chip, quick open, a decision's source). */
export async function openFromOutside(path: string): Promise<void> {
  const absolute = await absolutePath(path)
  if (!absolute) return console.warn(`Cannot open ${path}: not an absolute path`)
  const opener = openers[openers.length - 1] ?? openFile
  opener(absolute)
}

/** sessionStorage keys of the per-browser-tab file list this replaced. */
const DROPPED_KEYS = ['openTabs', 'activeTabId', 'lastOpenFilePath', 'mobileFileShowTree'].map(
  (name) => `sovereign:file:${name}`
)

/** Follow the server's announcements. Returns the undo. */
export function initOpenFiles(ws: WsStore): () => void {
  if (typeof sessionStorage !== 'undefined') for (const key of DROPPED_KEYS) sessionStorage.removeItem(key)
  ws.subscribe(['threads'])
  const offs = [
    ws.on('thread.updated', (msg: any) => {
      const p = msg?.payload ?? msg
      if (p?.threadId && p.patch && 'openFiles' in p.patch) threadFiles.receive(p.threadId, p.patch.openFiles)
    }),
    ws.on('ws.reconnected', () => void threadFiles.resync(threadKey()))
  ]
  return () => {
    for (const off of offs) off()
    ws.unsubscribe(['threads'])
  }
}
