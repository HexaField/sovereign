/**
 * FilePanel — Unified file viewer with universal file tree, multi-file tab bar,
 * edit/view toggle, markdown rendering, image preview, rendered HTML (sandboxed)
 * and Monaco editor.
 *
 * The file tree shows ALL registered workspace roots (orgs), not just the
 * active workspace. Open files persist per-tab via sessionStorage.
 *
 * Desktop: file tree slides out as overlay drawer from left edge.
 * Mobile: file tree fills the view; tapping a file switches to viewer in-place.
 *
 * One layout is mounted, from a media query. The parts live in `./files/`: api, session (open file, draft,
 * last-open-wins), tree-state, FileTree, FileTabs, FileToolbar, FileViewer, MonacoEditor.
 */
import { Component, Show, createEffect, createSignal, onCleanup, onMount, batch } from 'solid-js'
import { createDesktopLayout } from '../../../lib/media-query.js'
import {
  lastOpenFilePath,
  setLastOpenFilePath,
  mobileFileShowTree,
  setMobileFileShowTree,
  openFileTabs,
  activeFileTabId,
  setActiveFileTabId,
  openFileTab,
  closeFileTab,
  type OpenFileTab
} from '../store.js'
import { wsStore } from '../../../ws/index.js'
import { activeFileEffect } from './file-events.js'
import { readFile, saveFile, type FileNode } from './files/api.js'
import { fileName, getExt, getLanguage } from './files/file-kind.js'
import { createFileSession } from './files/session.js'
import { createFileTreeState } from './files/tree-state.js'
import { FileTree } from './files/FileTree.js'
import { FileTabBar } from './files/FileTabs.js'
import { FileToolbar } from './files/FileToolbar.js'
import { FileViewer } from './files/FileViewer.js'
import { MonacoEditor } from './files/MonacoEditor.js'
import { TreeContextMenu, type TreeMenuTarget } from './files/TreeContextMenu.js'

const FilePanel: Component = () => {
  const desktop = createDesktopLayout()
  const session = createFileSession({
    read: readFile,
    write: saveFile,
    confirmDiscard: (p) => confirm(`Discard unsaved changes to ${fileName(p)}?`)
  })
  onCleanup(() => session.dispose())
  const tree = createFileTreeState(session.path)
  const [drawerOpen, setDrawerOpen] = createSignal(false)
  const [ctxMenu, setCtxMenu] = createSignal<TreeMenuTarget | null>(null)

  /** Point the tab bar and the stored path back at the open file (a tab click or file chip asked for another). */
  const keepSelection = () => {
    const p = session.path()
    setLastOpenFilePath(p)
    const tab = openFileTabs().find((t) => t.path === p)
    if (tab) setActiveFileTabId(tab.id)
  }

  // ── File operations (always absolute paths) ──
  const openFile = (filePath: string) => {
    if (filePath === session.path() && session.dirty()) {
      // The file is open with edits: show it rather than reload it over them.
      setDrawerOpen(false)
      return
    }
    if (!session.confirmLeave()) return keepSelection()
    openFileTab(filePath, '_workspace')
    if (!desktop()) setMobileFileShowTree(false)
    setDrawerOpen(false)
    void session.load(filePath)
  }

  const selectTab = (tab: OpenFileTab) => {
    if (session.path() !== tab.path) openFile(tab.path)
  }

  const closeTab = (tab: OpenFileTab) => {
    if (tab.path === session.path() && !session.confirmLeave()) return
    closeFileTab(tab.id)
  }

  const backToTree = () => {
    if (!session.confirmLeave()) return
    setMobileFileShowTree(true)
    setLastOpenFilePath(null)
    session.clear()
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault()
      void session.save()
    }
  }

  const openCtxMenu = (e: MouseEvent, node: FileNode, rootPath: string) => {
    e.preventDefault()
    setCtxMenu({ x: e.clientX, y: e.clientY, node, rootPath })
  }
  const closeCtxMenu = () => setCtxMenu(null)

  // ── Restore persisted file on mount + subscribe to file changes ──
  onMount(() => {
    document.addEventListener('click', closeCtxMenu)

    // Restore the active tab from sessionStorage
    const tabs = openFileTabs()
    const activeId = activeFileTabId()
    if (activeId && tabs.length > 0) {
      const activeTab = tabs.find((t) => t.id === activeId)
      if (activeTab) openFile(activeTab.path)
    } else {
      const stored = lastOpenFilePath()
      if (stored && !mobileFileShowTree()) openFile(stored)
    }

    wsStore.subscribe(['files'])
    const offChanged = wsStore.on('file.changed', (msg: any) => {
      const changedPath = msg.fullPath || msg.path
      if (!changedPath) return
      const active = session.path()
      const effect = activeFileEffect(active, changedPath, msg.kind)
      if (effect === 'clear') {
        batch(() => {
          session.clear()
          setLastOpenFilePath(null)
        })
      } else if (effect === 'reload' && active && !session.dirty()) {
        openFile(active)
      }
      // Refresh the tree for the affected root
      if (msg.root) void tree.refreshRoot(msg.root)
    })
    onCleanup(() => {
      offChanged()
      wsStore.unsubscribe(['files'])
    })
  })

  // Open lastOpenFilePath whenever it changes externally (file chip, quick open, a closed tab)
  createEffect(() => {
    const stored = lastOpenFilePath()
    if (!stored || session.loading()) return
    if (session.path() === stored) return
    openFile(stored)
  })

  // Scroll to the open file whenever the tree comes into view.
  createEffect(() => {
    if (drawerOpen() || mobileFileShowTree()) tree.scrollToActive()
  })

  onCleanup(() => document.removeEventListener('click', closeCtxMenu))

  const hasFile = () => !!session.data() && !!session.path()

  const treeView = (cls: string) => (
    <FileTree
      class={cls}
      tree={tree}
      activeFilePath={session.path()}
      onSelectFile={openFile}
      onContextMenu={openCtxMenu}
    />
  )

  const toolbar = () => (
    <FileToolbar
      session={session}
      desktop={desktop()}
      drawerOpen={drawerOpen()}
      onToggleDrawer={() => setDrawerOpen(!drawerOpen())}
      showBack={!desktop() && !mobileFileShowTree()}
      onBack={backToTree}
    />
  )

  /** Error, loading, then the file in View or Edit mode. */
  const content = () => (
    <>
      <Show when={session.error()}>
        <div class="p-4 text-sm" style={{ color: 'var(--c-danger, #ef4444)' }}>
          {session.error()}
        </div>
      </Show>
      <Show when={session.loading()}>
        <div class="p-4 text-sm" style={{ color: 'var(--c-text-muted)' }}>
          Loading…
        </div>
      </Show>
      <Show when={hasFile() && !session.loading()}>
        <Show when={session.mode() === 'edit'} fallback={<FileViewer session={session} />}>
          <MonacoEditor
            value={session.draft()}
            language={getLanguage(getExt(session.path() ?? ''))}
            onChange={session.edit}
            onSave={() => void session.save()}
          />
        </Show>
      </Show>
    </>
  )

  const DesktopLayout: Component = () => (
    <div class="relative flex h-full flex-col overflow-hidden" onKeyDown={handleKeyDown}>
      <FileTabBar onSelectTab={selectTab} onCloseTab={closeTab} />
      {toolbar()}
      <div class="relative flex-1 overflow-hidden">
        {/* Drawer backdrop */}
        <Show when={drawerOpen()}>
          <div
            class="absolute inset-0 z-20"
            style={{ background: 'rgba(0,0,0,0.35)', 'backdrop-filter': 'blur(1px)' }}
            onClick={() => setDrawerOpen(false)}
          />
        </Show>

        {/* Drawer panel */}
        <div
          class="absolute top-0 bottom-0 left-0 z-30 flex flex-col overflow-hidden transition-transform duration-200"
          style={{
            width: '260px',
            background: 'var(--c-bg-raised)',
            'border-right': '1px solid var(--c-border)',
            transform: drawerOpen() ? 'translateX(0)' : 'translateX(-100%)'
          }}
        >
          <div
            class="flex items-center justify-between border-b px-3 py-1.5"
            style={{ 'border-color': 'var(--c-border)' }}
          >
            <span class="text-[10px] tracking-wider uppercase" style={{ color: 'var(--c-text-muted)' }}>
              Explorer
            </span>
            <button
              class="cursor-pointer rounded p-1 text-[14px] transition-colors"
              style={{ color: 'var(--c-text-muted)', background: 'transparent' }}
              onClick={() => setDrawerOpen(false)}
            >
              ✕
            </button>
          </div>
          {treeView('flex-1')}
        </div>

        {/* Content area */}
        <div class="h-full overflow-hidden">
          <Show when={!hasFile() && !session.loading() && !session.error()}>
            <div class="flex h-full items-center justify-center">
              <button
                class="cursor-pointer rounded px-4 py-2 text-sm transition-colors"
                style={{ background: 'var(--c-accent)', color: '#fff' }}
                onClick={() => setDrawerOpen(true)}
              >
                Browse files
              </button>
            </div>
          </Show>
          {content()}
        </div>
      </div>
    </div>
  )

  const MobileLayout: Component = () => (
    <div class="flex h-full flex-col overflow-hidden" onKeyDown={handleKeyDown}>
      <Show
        when={mobileFileShowTree()}
        fallback={
          <>
            <FileTabBar onSelectTab={selectTab} onCloseTab={closeTab} />
            {toolbar()}
            <div class="flex-1 overflow-hidden">{content()}</div>
          </>
        }
      >
        <div class="border-b px-3 py-2" style={{ 'border-color': 'var(--c-border)' }}>
          <span class="text-[10px] tracking-wider uppercase" style={{ color: 'var(--c-text-muted)' }}>
            Files
          </span>
        </div>
        {treeView('flex-1')}
      </Show>
    </div>
  )

  return (
    <>
      <Show when={desktop()} fallback={<MobileLayout />}>
        <DesktopLayout />
      </Show>

      <Show when={ctxMenu()}>
        {(menu) => (
          <TreeContextMenu
            {...menu()}
            onClose={closeCtxMenu}
            onRefresh={() => void tree.refreshRoot(menu().rootPath)}
          />
        )}
      </Show>
    </>
  )
}

export default FilePanel
