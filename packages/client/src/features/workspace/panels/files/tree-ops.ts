// What the file tree's new file, new folder, rename, delete and upload are doing: the picked entry, the name
// being typed, the delete being confirmed, the upload clash being decided, and the uploads under way.
//
// Plain signals and no effects, so it runs (and is tested) outside a component.
// - A name is checked against the folder's listing as typed; the server refuses a clash it raced with (409).
// - An upload asks the server which names exist first, so a clash is decided before any bytes are sent.
// - After each change the folder is refetched at once, not after the file watcher's event.

import { createSignal, type Accessor } from 'solid-js'
import {
  absOf,
  baseName,
  entryOf,
  folderFor,
  joinRel,
  nameError,
  parentOf,
  type TreeEntry,
  type TreeFolder
} from './file-ops.js'

export type Clash = 'replace' | 'keep'

/** The answer of an upload: done, or why not (with the names that clashed, when that was why). */
export type UploadResult = { ok: true } | { ok: false; error: string; clashes?: string[] }

export interface TreeOpsApi {
  /** Each resolves to the error to show, or null when done. */
  create(rootPath: string, rel: string, type: TreeEntry['type']): Promise<string | null>
  rename(rootPath: string, rel: string, newName: string): Promise<string | null>
  remove(rootPath: string, rel: string): Promise<string | null>
  /** Which of these absolute paths are files already. */
  existing(paths: string[]): Promise<string[]>
  upload(
    req: { rootPath: string; dir: string; files: File[]; clash: Clash | 'refuse' },
    onProgress: (loaded: number, total: number) => void
  ): { done: Promise<UploadResult>; abort: () => void }
}

export interface TreeOpsDeps {
  roots: Accessor<{ path: string }[]>
  /** The file on screen, absolute. */
  activePath: Accessor<string | null>
  /** The names listed in a folder, as far as the tree has loaded it. */
  namesIn: (folder: TreeFolder) => string[]
  /** Show a folder's contents (its root and every folder above it open). */
  expand: (folder: TreeFolder) => void
  /** An entry was added, changed or removed at this absolute path: refetch its folder. */
  changed: (absPath: string) => void
  /** A new file was made: open it. */
  opened: (absPath: string) => void
  /** An entry moved: open files in it follow. */
  moved: (from: string, to: string) => void
  /** An entry was deleted: open files in it close. */
  removed: (absPath: string) => void
  api: TreeOpsApi
}

export type Editing =
  | { kind: 'create'; type: TreeEntry['type']; folder: TreeFolder }
  | { kind: 'rename'; entry: TreeEntry }

export interface Upload {
  id: number
  names: string[]
  loaded: number
  total: number
  error: string | null
  abort: () => void
}

const parentFolder = (e: TreeEntry): TreeFolder => ({ rootPath: e.rootPath, dir: parentOf(e.path) })
const inside = (abs: string, entryAbs: string) => abs === entryAbs || abs.startsWith(entryAbs + '/')

export function createTreeOps(deps: TreeOpsDeps) {
  const [selected, setSelected] = createSignal<TreeEntry | null>(null)
  const [editing, setEditing] = createSignal<Editing | null>(null)
  const [editError, setEditError] = createSignal<string | null>(null)
  const [deleting, setDeleting] = createSignal<TreeEntry | null>(null)
  const [opError, setOpError] = createSignal<string | null>(null)
  const [clash, setClash] = createSignal<{ folder: TreeFolder; files: File[]; names: string[] } | null>(null)
  const [uploads, setUploads] = createSignal<Upload[]>([])
  let busy = false
  let nextId = 1

  /** Where a new entry or an upload goes: the picked entry's folder, else the open file's, else the first root. */
  const target = (): TreeFolder | null =>
    folderFor(selected() ?? entryOf(deps.activePath(), deps.roots()), deps.roots())

  function startCreate(type: TreeEntry['type'], folder = target()): void {
    if (!folder) return
    deps.expand(folder)
    setEditError(null)
    setEditing({ kind: 'create', type, folder })
  }

  function startRename(entry: TreeEntry): void {
    if (!entry.path) return
    setEditError(null)
    setEditing({ kind: 'rename', entry })
  }

  function cancelEdit(): void {
    setEditing(null)
    setEditError(null)
  }

  /** Make or rename the entry with the typed name. False while it stays open (refused, or a request is out). */
  async function commit(raw: string): Promise<boolean> {
    const edit = editing()
    if (!edit || busy) return false
    const name = raw.trim()
    const folder = edit.kind === 'create' ? edit.folder : parentFolder(edit.entry)
    const current = edit.kind === 'rename' ? baseName(edit.entry.path) : undefined
    const invalid = nameError(name, deps.namesIn(folder), current)
    if (invalid) return (void setEditError(invalid), false)
    if (name === current) return (cancelEdit(), true)
    busy = true
    try {
      const rel = joinRel(folder.dir, name)
      const failed =
        edit.kind === 'create'
          ? await deps.api.create(folder.rootPath, rel, edit.type)
          : await deps.api.rename(folder.rootPath, edit.entry.path, name)
      if (editing() !== edit) return true
      if (failed) return (void setEditError(failed), false)
      cancelEdit()
      const abs = absOf(folder.rootPath, rel)
      const type = edit.kind === 'create' ? edit.type : edit.entry.type
      setSelected({ rootPath: folder.rootPath, path: rel, type })
      deps.changed(abs)
      if (edit.kind === 'rename') {
        const from = absOf(folder.rootPath, edit.entry.path)
        deps.changed(from)
        deps.moved(from, abs)
      } else if (type === 'file') deps.opened(abs)
      return true
    } finally {
      busy = false
    }
  }

  async function confirmDelete(): Promise<void> {
    const entry = deleting()
    if (!entry || busy) return
    busy = true
    try {
      const failed = await deps.api.remove(entry.rootPath, entry.path)
      setDeleting(null)
      if (failed) return void setOpError(failed)
      const abs = absOf(entry.rootPath, entry.path)
      const sel = selected()
      if (sel && inside(absOf(sel.rootPath, sel.path), abs)) setSelected(null)
      deps.removed(abs)
      deps.changed(abs)
    } finally {
      busy = false
    }
  }

  const patchUpload = (id: number, change: Partial<Upload>) =>
    setUploads((all) => all.map((u) => (u.id === id ? { ...u, ...change } : u)))
  const dropUpload = (id: number) => setUploads((all) => all.filter((u) => u.id !== id))

  async function send(folder: TreeFolder, files: File[], how: Clash | 'refuse'): Promise<void> {
    const id = nextId++
    const names = files.map((f) => f.name)
    const total = files.reduce((n, f) => n + f.size, 0)
    setUploads((all) => [...all, { id, names, loaded: 0, total, error: null, abort: () => {} }])
    const { done, abort } = deps.api.upload({ rootPath: folder.rootPath, dir: folder.dir, files, clash: how }, (l, t) =>
      patchUpload(id, { loaded: l, total: t })
    )
    patchUpload(id, { abort })
    const result = await done
    if (!uploads().some((u) => u.id === id)) return // dismissed
    if (result.ok) {
      dropUpload(id)
      for (const name of names) deps.changed(absOf(folder.rootPath, joinRel(folder.dir, name)))
      return
    }
    // A file of the same name appeared after the check: ask now.
    if (result.clashes?.length) {
      dropUpload(id)
      return void setClash({ folder, files, names: result.clashes })
    }
    patchUpload(id, { error: result.error })
  }

  /** Upload into `folder` (default: the target), asking first when a name is taken. Resolves when it is over. */
  async function upload(files: File[], folder = target()): Promise<void> {
    if (!folder || !files.length) return
    deps.expand(folder)
    const paths = files.map((f) => absOf(folder.rootPath, joinRel(folder.dir, f.name)))
    let taken: string[] = []
    try {
      taken = await deps.api.existing(paths)
    } catch {
      // Unknown: the server still refuses a clash, and the answer asks then.
    }
    if (taken.length) return void setClash({ folder, files, names: taken.map((p) => baseName(p)) })
    await send(folder, files, 'refuse')
  }

  /** The clash dialog's answer; null cancels the upload. */
  function resolveClash(how: Clash | null): void {
    const c = clash()
    setClash(null)
    if (c && how) void send(c.folder, c.files, how)
  }

  return {
    selected,
    select: setSelected,
    target,
    editing,
    editError,
    /** The typed name changed: the last refusal no longer applies. */
    clearEditError: () => void setEditError(null),
    startCreate,
    startRename,
    cancelEdit,
    commit,
    deleting,
    askDelete: (entry: TreeEntry) => void (entry.path && setDeleting(entry)),
    cancelDelete: () => void setDeleting(null),
    confirmDelete,
    opError,
    dismissError: () => void setOpError(null),
    clash,
    resolveClash,
    upload,
    uploads,
    /** Close an upload's line: stops it when still sending. */
    dismissUpload(id: number): void {
      uploads()
        .find((u) => u.id === id)
        ?.abort()
      dropUpload(id)
    }
  }
}

export type TreeOps = ReturnType<typeof createTreeOps>
