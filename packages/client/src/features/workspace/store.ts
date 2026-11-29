import { createSignal } from 'solid-js'
import { apiFetch } from '../../lib/api.js'
import { fetchThreadsForOrg, setActiveOrgIdForThreads, switchWorkspaceThreads } from '../threads/store.js'
import { syncViewToUrl, activeView } from '../nav/store.js'
import { tabsShownIn, type IconName, type MobileTab, type SidebarTab } from './tab-registry.js'
import { storedSplit, toggledSplit, type SplitState } from './split.js'

export interface WorkspaceContext {
  orgId: string
  orgName: string
  activeProjectId: string | null
  activeProjectName: string | null
}

// §3.3 — Sidebar tabs: the registry's desktop tabs
export type { SidebarTab, MobileTab } from './tab-registry.js'

export const SIDEBAR_TABS: { key: SidebarTab; label: string; icon: IconName }[] = tabsShownIn('desktop').map((t) => ({
  key: t.id as SidebarTab,
  label: t.title,
  icon: t.icon
}))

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
// File-related state (open tabs, expanded dirs) → sessionStorage (per-tab isolation).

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

// §3.3 — Active sidebar tab
export const [activeSidebarTab, _setActiveSidebarTab] = createSignal<SidebarTab>('git')

export function setActiveSidebarTab(tab: SidebarTab): void {
  const prev = activeSidebarTab()
  _setActiveSidebarTab(tab)
  writeStorage(wsKey(currentPersistKey(), 'activeSidebarTab'), tab)
  if (tab === 'diff') {
    setMainContentView('diff')
  } else if (prev === 'diff' && mainContentView() === 'diff') {
    setMainContentView('files')
  }
}

// §7.3 — Mobile workspace tabs: the registry's phone tabs
export const MOBILE_TAB_ORDER: { key: MobileTab; label: string }[] = tabsShownIn('phone').map((t) => ({
  key: t.id as MobileTab,
  label: t.title
}))

const MOBILE_TAB_KEY = 'sovereign:mobile-tab'

function loadMobileTab(): MobileTab {
  if (typeof localStorage === 'undefined') return 'files'
  try {
    const val = localStorage.getItem(MOBILE_TAB_KEY)
    if (val && MOBILE_TAB_ORDER.some((t) => t.key === val)) return val as MobileTab
  } catch {
    /* ignore */
  }
  return 'files'
}

export const [activeMobileTab, _setActiveMobileTab] = createSignal<MobileTab>(loadMobileTab())

export function setActiveMobileTab(tab: MobileTab): void {
  _setActiveMobileTab(tab)
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(MOBILE_TAB_KEY, tab)
    } catch {
      /* ignore */
    }
  }
}

/** Swipe to next/previous mobile tab. Returns the new tab key. */
export function swipeMobileTab(direction: 'left' | 'right'): MobileTab {
  const current = activeMobileTab()
  const idx = MOBILE_TAB_ORDER.findIndex((t) => t.key === current)
  const next = direction === 'left' ? Math.min(idx + 1, MOBILE_TAB_ORDER.length - 1) : Math.max(idx - 1, 0)
  const tab = MOBILE_TAB_ORDER[next].key
  setActiveMobileTab(tab)
  return tab
}

/** Check if viewport is mobile width */
export function isMobileWidth(): boolean {
  if (typeof window === 'undefined') return false
  return window.innerWidth < 768
}

// §7.4 — Mobile file panel persistence (sessionStorage — per-tab)
export const [lastOpenFilePath, _setLastOpenFilePath] = createSignal<string | null>(null)
export const [mobileFileShowTree, _setMobileFileShowTree] = createSignal(true)
export const [persistedExpandedDirs, _setPersistedExpandedDirs] = createSignal<string[]>([])

export function setLastOpenFilePath(v: string | null): void {
  _setLastOpenFilePath(v)
  writeSession('sovereign:file:lastOpenFilePath', v)
}

export function setMobileFileShowTree(v: boolean): void {
  _setMobileFileShowTree(v)
  writeSession('sovereign:file:mobileFileShowTree', v)
}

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

// §3.6 — Open file tabs in main content (sessionStorage — per-tab isolation)
export interface OpenFileTab {
  id: string
  path: string
  projectId: string
  label: string
}

const SESSION_TABS_KEY = 'sovereign:file:openTabs'
const SESSION_ACTIVE_TAB_KEY = 'sovereign:file:activeTabId'

export const [openFileTabs, setOpenFileTabs] = createSignal<OpenFileTab[]>(
  readSession<OpenFileTab[]>(SESSION_TABS_KEY, [])
)
export const [activeFileTabId, setActiveFileTabId] = createSignal<string | null>(
  readSession<string | null>(SESSION_ACTIVE_TAB_KEY, null, (v) => (v === 'null' ? null : v))
)

function persistTabs(): void {
  writeSession(SESSION_TABS_KEY, openFileTabs())
  writeSession(SESSION_ACTIVE_TAB_KEY, activeFileTabId())
}

export function openFileTab(filePath: string, projectId: string): void {
  const id = `file:${projectId}:${filePath}`
  const label = filePath.split('/').pop() ?? filePath
  setOpenFileTabs((prev) => {
    if (prev.some((t) => t.id === id)) return prev
    return [...prev, { id, path: filePath, projectId, label }]
  })
  setActiveFileTabId(id)
  setLastOpenFilePath(filePath)
  persistTabs()
}

// §3.4 — Main content view types
export type MainContentView = 'files' | 'diff' | 'planning-dag' | 'issue-detail'

export interface IssueDetailParams {
  orgId: string
  projectId: string
  issueId: string
}

export const [mainContentView, _setMainContentView] = createSignal<MainContentView>('files')

export function setMainContentView(view: MainContentView): void {
  _setMainContentView(view)
  writeStorage(wsKey(currentPersistKey(), 'mainContentView'), view)
}
export const [issueDetailParams, setIssueDetailParams] = createSignal<IssueDetailParams | null>(null)

export function openPlanningDAG(): void {
  setMainContentView('planning-dag')
  // Also switch mobile tab so it works on mobile
  setActiveMobileTab('planning-dag')
}

export function openIssueDetail(orgId: string, projectId: string, issueId: string): void {
  setIssueDetailParams({ orgId, projectId, issueId })
  setMainContentView('issue-detail')
}

export function openDiffView(): void {
  setActiveSidebarTab('diff')
  setMainContentView('diff')
  setActiveMobileTab('diff')
}

export function closePlanningView(): void {
  setMainContentView('files')
  setIssueDetailParams(null)
}

export function closeFileTab(id: string): void {
  setOpenFileTabs((prev) => {
    const next = prev.filter((t) => t.id !== id)
    if (activeFileTabId() === id) {
      const newActive = next.length > 0 ? next[next.length - 1].id : null
      setActiveFileTabId(newActive)
      const newTab = next.find((t) => t.id === newActive)
      _setLastOpenFilePath(newTab?.path ?? null)
    }
    return next
  })
  persistTabs()
}

// §3.1 — Sidebar width and collapsed state
export const SIDEBAR_DEFAULT_WIDTH = 260
export const SIDEBAR_MIN_WIDTH = 180
export const SIDEBAR_MAX_WIDTH = 400
export const SIDEBAR_SNAP_THRESHOLD = 100

export const [sidebarCollapsed, _setSidebarCollapsed] = createSignal(false)
export const [sidebarWidth, _setSidebarWidth] = createSignal(SIDEBAR_DEFAULT_WIDTH)

export function setSidebarWidth(v: number): void {
  _setSidebarWidth(v)
  writeStorage(wsKey(currentPersistKey(), 'sidebarWidth'), v)
}

export function setSidebarCollapsed(v: boolean): void {
  _setSidebarCollapsed(v)
  writeStorage(wsKey(currentPersistKey(), 'sidebarCollapsed'), v)
}

export function toggleSidebar(): void {
  setSidebarCollapsed(!sidebarCollapsed())
}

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
  _setSidebarWidth(readStorage(wsKey(threadId, 'sidebarWidth'), SIDEBAR_DEFAULT_WIDTH))
  _setChatPanelWidth(readStorage(wsKey(threadId, 'chatPanelWidth'), CHAT_PANEL_DEFAULT_WIDTH))
  _setChatPanelRatio(readStorage(wsKey(threadId, 'chatPanelRatio'), CHAT_PANEL_DEFAULT_RATIO))
  _setSidebarCollapsed(readStorage(wsKey(threadId, 'sidebarCollapsed'), false))
  _setSplitState(
    storedSplit(
      readStorage<string | null>(wsKey(threadId, 'split'), null, (v) => v),
      readStorage(wsKey(threadId, 'chatExpanded'), false),
      readStorage(wsKey(threadId, 'chatCollapsed'), false)
    )
  )
  const tab = readStorage<string>(wsKey(threadId, 'activeSidebarTab'), 'git', (v) => v)
  if (SIDEBAR_TABS.some((t) => t.key === tab)) {
    _setActiveSidebarTab(tab as SidebarTab)
  }
  const view = readStorage<string>(wsKey(threadId, 'mainContentView'), 'files', (v) => v)
  const validViews: string[] = ['files', 'diff', 'planning-dag', 'issue-detail']
  _setMainContentView(validViews.includes(view) ? (view as MainContentView) : 'files')
  // File state → sessionStorage (per-tab isolation)
  _setLastOpenFilePath(
    readSession<string | null>('sovereign:file:lastOpenFilePath', null, (v) => (v === 'null' ? null : v))
  )
  _setMobileFileShowTree(readSession('sovereign:file:mobileFileShowTree', true))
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
  _setActiveMobileTab('files')
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(STORAGE_KEY)
      localStorage.removeItem(MOBILE_TAB_KEY)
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
