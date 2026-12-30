// The open file: its content, the unsaved draft, view/edit mode, loading and saving.
//
// Plain signals and no effects, so it runs (and is tested) outside a component.
// - Last open wins: a slow response for a file opened earlier never replaces the newer one.
// - Unsaved edits are never dropped silently: `confirmLeave` asks before another file replaces them.

import { createSignal } from 'solid-js'
import { createLatest, isAbort } from '../../../../lib/latest.js'
import type { FileData } from './api.js'

export type FileMode = 'view' | 'edit'

export interface FileSessionDeps {
  read: (path: string, signal: AbortSignal) => Promise<FileData>
  write: (path: string, content: string) => Promise<void>
  /** Asked before unsaved edits to `path` are dropped; true drops them. */
  confirmDiscard: (path: string) => boolean
}

export function createFileSession(deps: FileSessionDeps) {
  const [path, setPath] = createSignal<string | null>(null)
  const [data, setData] = createSignal<FileData | null>(null)
  // The content as last read or saved, and the editor's content.
  const [saved, setSaved] = createSignal('')
  const [draft, setDraft] = createSignal('')
  const [mode, setMode] = createSignal<FileMode>('view')
  const [loading, setLoading] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const requests = createLatest()

  const dirty = () => draft() !== saved()

  /** Drop the unsaved edits. */
  const discard = () => setDraft(saved())

  /** Drop the file's content, edits and all. */
  const forget = () => {
    setData(null)
    setSaved('')
    setDraft('')
  }

  /** Whether the open file may be replaced: no unsaved edits, or the user agreed to drop them (dropped here). */
  function confirmLeave(): boolean {
    const p = path()
    if (!dirty() || !p) return true
    if (!deps.confirmDiscard(p)) return false
    discard()
    return true
  }

  /** Show `p`, read fresh from the server. Call `confirmLeave` first when unsaved edits may be open. */
  async function load(p: string): Promise<void> {
    const token = requests.begin()
    setPath(p)
    setMode('view')
    setError(null)
    setLoading(true)
    // Nothing of the last file stays: a read that fails must not leave its content to be saved under `p`.
    forget()
    try {
      const d = await deps.read(p, token.signal)
      if (!requests.isCurrent(token)) return
      setData(d)
      setSaved(d.content)
      setDraft(d.content)
    } catch (e) {
      if (isAbort(e) || !requests.isCurrent(token)) return
      setError((e as Error).message)
    }
    if (requests.isCurrent(token)) setLoading(false)
  }

  async function save(): Promise<void> {
    const p = path()
    if (!p || !data() || !dirty()) return
    const content = draft()
    setSaving(true)
    try {
      await deps.write(p, content)
      // Another file may be on screen by now; its content is not this write's.
      if (path() === p) setSaved(content)
    } catch (e) {
      if (path() === p) setError((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  /** Forget the open file (it was deleted, or the user went back to the tree). */
  function clear(): void {
    requests.cancel()
    setLoading(false)
    setPath(null)
    forget()
  }

  /** The open file was renamed or moved to `p`: same content, edits and mode, saved there from now on. */
  function relocate(p: string): void {
    setPath(p)
    const d = data()
    if (d) setData({ ...d, path: p })
  }

  return {
    path,
    data,
    draft,
    mode,
    setMode,
    loading,
    saving,
    error,
    dirty,
    /** The editor's content changed. */
    edit: (content: string) => void setDraft(content),
    discard,
    confirmLeave,
    load,
    save,
    clear,
    relocate,
    dispose: () => requests.cancel()
  }
}

export type FileSession = ReturnType<typeof createFileSession>
