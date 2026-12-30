import { createSignal } from 'solid-js'
import { apiFetch } from '../../lib/api.js'
import { fetchThreadsForOrg, setActiveOrgIdForThreads, switchWorkspaceThreads } from '../threads/store.js'
import { syncViewToUrl, activeView, setActiveView } from '../nav/store.js'
import { storedSplit, toggledSplit, type SplitState } from './split.js'

export interface WorkspaceContext {
  orgId: string
  orgName: string
  activeProjectId: string | null
  activeProjectName: string | null
}

// --- Per-thread persisted workspace state ---

const [workspaceThreadId, _setWorkspaceThreadId] = createSignal<string>('_default')

function wsKey(threadId: string, name: string): string {
  return `sovereign:ws:thread:${threadId}:${name}`
}

function currentPersistKey(): string {
  return workspaceThreadId()
}

// --- Storage helpers ---
// Layout/panel state → localStorage (shared across tabs).
// The file tree's expanded folders → sessionStorage (per-tab isolation). The open files live on the thread, on
// the server (open-files.ts).

function readStorage<T>(key: string, fallback: T, parse: (v: string) => T = JSON.parse): T {
  if (typeof localStorage === 'undefined') return fallback
  try {
    const v = localStorage.getItem(key)
    if (v !== null) return parse(v)
  } catch {
    /* ignore */
  }
  return fallback
}

function writeStorage(key: string, value: unknown): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value))
  } catch {
    /* ignore */
  }
}

function readSession<T>(key: string, fallback: T, parse: (v: string) => T = JSON.parse): T {
  if (typeof sessionStorage === 'undefined') return fallback
  try {
    const v = sessionStorage.getItem(key)
    if (v !== null) return parse(v)
  } catch {
    /* ignore */
  }
  return fallback
}

function writeSession(key: string, value: unknown): void {
  if (typeof sessionStorage === 'undefined') return
  try {
    sessionStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value))
  } catch {
    /* ignore */
  }
}

// The workspace's two views: the file view and the thread's work (its PRs and issues). One signal for the desktop
// pane and the phone; it survives a reload.
export type WorkspaceView = 'files' | 'work'
export const WORKSPACE_VIEWS: ReadonlyArray<{ key: WorkspaceView; label: string }> = [
  { key: 'files', label: 'Files' },
  { key: 'work', label: 'Work' }
]

const WORKSPACE_VIEW_KEY = 'sovereign:workspace-view'

/** The stored view; 'review', the Work view's old name, is the Work view. */
export function loadWorkspaceView(): WorkspaceView {
  const v = readStorage<string>(WORKSPACE_VIEW_KEY, 'files', (s) => s)
  return v === 'work' || v === 'review' ? 'work' : 'files'
}

export const [workspaceView, _setWorkspaceView] = createSignal<WorkspaceView>(loadWorkspaceView())

export function setWorkspaceView(view: WorkspaceView): void {
  _setWorkspaceView(view)
  writeStorage(WORKSPACE_VIEW_KEY, view)
}

/** Check if viewport is mobile width */
export function isMobileWidth(): boolean {
  if (typeof window === 'undefined') return false
  return window.innerWidth < 768
}

// §7.4 — The file tree's expanded folders (sessionStorage — per-tab)
export const [persistedExpandedDirs, _setPersistedExpandedDirs] = createSignal<string[]>([])

export function setPersistedExpandedDirs(dirs: string[]): void {
  _setPersistedExpandedDirs(dirs)
  writeSession('sovereign:file:expandedDirs', dirs)
}

// §3.2 — The workspace/chat split (see split.ts): which panes show, shared by both layouts.
export const [splitState, _setSplitState] = createSignal<SplitState>('split')

export function setSplitState(v: SplitState): void {
  _setSplitState(v)
  writeStorage(wsKey(currentPersistKey(), 'split'), v)
}

export function toggleSplit(): void {
  setSplitState(toggledSplit(splitState()))
}

/** Reopen the workspace if the chat covers it, e.g. to show a file. */
export function showWorkspace(): void {
  if (splitState() === 'chat') setSplitState('split')
}

/** Thread settings' Open Work: the workspace on the Work view, shown when the chat covers it. */
export function openWork(): void {
  setWorkspaceView('work')
  setActiveView('workspace')
  showWorkspace()
}

// §3.5 — The chat's size in the split: a width on the desktop, a share of the height on the phone.
export const CHAT_PANEL_DEFAULT_WIDTH = 360
export const CHAT_PANEL_DEFAULT_RATIO = 0.5
export const [chatPanelWidth, _setChatPanelWidth] = createSignal(CHAT_PANEL_DEFAULT_WIDTH)
export const [chatPanelRatio, _setChatPanelRatio] = createSignal(CHAT_PANEL_DEFAULT_RATIO)

export function setChatPanelWidth(v: number): void {
  _setChatPanelWidth(v)
  writeStorage(wsKey(currentPersistKey(), 'chatPanelWidth'), v)
}

export function setChatPanelRatio(v: number): void {
  _setChatPanelRatio(v)
  writeStorage(wsKey(currentPersistKey(), 'chatPanelRatio'), v)
}

// §3.5 — Active thread key for right panel. Empty = no thread selected; the
// live selection is driven by the threads store (it picks the most-recent
// thread on load). No thread label is assumed to exist.
export const [activeThreadKey, setActiveThreadKey] = createSignal('')

const STORAGE_KEY = 'sovereign:active-workspace'

function readWorkspaceFromUrl(): string | null {
  if (typeof location === 'undefined') return null
  const params = new URLSearchParams(location.search)
  return params.get('workspace')
}

function loadFromStorage(): WorkspaceContext | null {
  // URL takes priority
  const urlWorkspace = readWorkspaceFromUrl()
  if (urlWorkspace) {
    return { orgId: urlWorkspace, orgName: urlWorkspace, activeProjectId: null, activeProjectName: null }
  }
  // Fall back to localStorage for backward compat (first load migration)
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      // Migrate: remove from localStorage so it doesn't interfere with other tabs
      localStorage.removeItem(STORAGE_KEY)
      return JSON.parse(raw)
    }
  } catch {
    /* ignore */
  }
  return null
}

const initial = loadFromStorage() || {
  orgId: '_global',
  orgName: 'Global',
  activeProjectId: null,
  activeProjectName: null
}

export const [activeWorkspace, _setActiveWorkspace] = createSignal<WorkspaceContext | null>(initial)

export function setActiveWorkspace(orgId: string, orgName?: string): void {
  const ctx: WorkspaceContext = {
    orgId,
    orgName: orgName || orgId,
    activeProjectId: null,
    activeProjectName: null
  }
  _setActiveWorkspace(ctx)
  syncViewToUrl(activeView(), orgId)
  switchWorkspaceThreads(orgId)
}

/**
 * Switch the active workspace to match the workspace a thread belongs to,
 * without disturbing the current threadKey. Used by the App-level coordinator
 * effect that keeps the dropdown in sync when navigation originates from the
 * dashboard thread list, a notification click, or a hash change — paths that
 * update threadKey directly without going through the dropdown.
 *
 * Unlike setActiveWorkspace, this does NOT call switchWorkspaceThreads (which
 * would auto-pick the first thread and clobber the target). It refreshes the
 * thread list via fetchThreadsForOrg, which only auto-picks when threadKey is
 * empty.
 */
export function syncWorkspaceForThread(orgId: string, orgName?: string): void {
  const current = activeWorkspace()
  if (current?.orgId === orgId) return
  const ctx: WorkspaceContext = {
    orgId,
    orgName: orgName || orgId,
    activeProjectId: null,
    activeProjectName: null
  }
  _setActiveWorkspace(ctx)
  syncViewToUrl(activeView(), orgId)
  setActiveOrgIdForThreads(orgId)
  fetchThreadsForOrg(orgId)
  // Resolve the org name lazily so the dropdown label matches the picker.
  if (!orgName && orgId !== '_global') {
    void apiFetch(`/api/orgs/${encodeURIComponent(orgId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((org: { id: string; name: string } | null) => {
        if (!org?.name) return
        const now = activeWorkspace()
        if (now?.orgId !== orgId) return
        _setActiveWorkspace({ ...now, orgName: org.name })
      })
      .catch(() => {})
  }
}

/** Restore layout panel state from localStorage for a given thread. */
function restoreWorkspacePanelState(threadId: string): void {
  _setChatPanelWidth(readStorage(wsKey(threadId, 'chatPanelWidth'), CHAT_PANEL_DEFAULT_WIDTH))
  _setChatPanelRatio(readStorage(wsKey(threadId, 'chatPanelRatio'), CHAT_PANEL_DEFAULT_RATIO))
  _setSplitState(
    storedSplit(
      readStorage<string | null>(wsKey(threadId, 'split'), null, (v) => v),
      readStorage(wsKey(threadId, 'chatExpanded'), false),
      readStorage(wsKey(threadId, 'chatCollapsed'), false)
    )
  )
  // The tree's folders → sessionStorage (per-tab isolation)
  _setPersistedExpandedDirs(readSession<string[]>('sovereign:file:expandedDirs', []))
}

/** Switch workspace panel state to match a thread. Called on thread changes. */
export function restoreWorkspaceForThread(threadId: string): void {
  _setWorkspaceThreadId(threadId)
  restoreWorkspacePanelState(threadId)
}

export function setActiveProject(projectId: string, projectName?: string): void {
  const current = activeWorkspace()
  if (!current) return
  const ctx: WorkspaceContext = {
    ...current,
    activeProjectId: projectId,
    activeProjectName: projectName || projectId
  }
  _setActiveWorkspace(ctx)
}

/** @internal — for testing */
export function _resetWorkspaceStore(): void {
  _setActiveWorkspace(null)
  _setWorkspaceView('files')
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(STORAGE_KEY)
      localStorage.removeItem(WORKSPACE_VIEW_KEY)
    } catch {
      /* ignore */
    }
  }
}

/**
 * Auto-select the first project if none is selected.
 * Call this once on app init (e.g. in App.tsx onMount).
 */
export async function autoSelectProject(): Promise<void> {
  const ws = activeWorkspace()
  if (!ws) return

  // Resolve org name if we only had an ID from URL
  if (ws.orgName === ws.orgId && ws.orgId !== '_global') {
    try {
      const res = await apiFetch(`/api/orgs/${encodeURIComponent(ws.orgId)}`)
      if (res.ok) {
        const org: { id: string; name: string } = await res.json()
        if (org.name) {
          const updated = { ...ws, orgName: org.name }
          _setActiveWorkspace(updated)
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (ws.activeProjectId) return // already selected

  // Don't auto-select a project — let the file explorer show the org root.
  // The user can explicitly select a project from the workspace header.
}
