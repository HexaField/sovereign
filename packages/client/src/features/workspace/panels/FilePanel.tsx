/**
 * FilePanel — the file view: one header row (drawer button, open files, actions), the file under it (rendered
 * markdown, image, sandboxed HTML or the Monaco editor), and the file tree in a drawer over the left edge.
 *
 * The file tree shows ALL registered workspace roots (orgs), not just the active workspace. The open files
 * belong to the active thread (`../open-files.ts`), so every device shows the same tabs; the panel follows the
 * thread's shown file unless it holds unsaved edits.
 *
 * On a desktop the view picker (Files / Review) is the right-most item of the header row. On a phone the actions
 * sit behind one button, and the drawer's header carries the view picker that the workspace shows as a row of
 * its own above its other views.
 *
 * The parts live in `./files/`: api, session (loaded file, draft, last-open-wins), open-tabs (session and open
 * list together), tree-state, FileTree, FileToolbar, FileTabs, FileViewer, MonacoEditor.
 */
import { Component, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from 'solid-js'
import { createDesktopLayout } from '../../../lib/media-query.js'
import { setWorkspaceView, type WorkspaceView } from '../store.js'
import { closeFile, moveFile, openFile, openFiles, takeOpens } from '../open-files.js'
import { threadKey } from '../../threads/store.js'
import { ViewPicker } from '../ViewPicker.js'
import { wsStore } from '../../../ws/index.js'
import { activeFileEffect } from './file-events.js'
import { readFile, saveFile, type FileNode } from './files/api.js'
import { fileName, getExt, getLanguage } from './files/file-kind.js'
import { createFileSession } from './files/session.js'
import { createOpenTabs, drawerAfterOpen } from './files/open-tabs.js'
import { createFileTreeState } from './files/tree-state.js'
import { FileTree } from './files/FileTree.js'
import { FileToolbar } from './files/FileToolbar.js'
import { FileViewer } from './files/FileViewer.js'
import { MonacoEditor } from './files/MonacoEditor.js'
import { PathNote } from './files/copy-path.js'
import { TreeContextMenu, type TreeMenuTarget } from './files/TreeContextMenu.js'

const FilePanel: Component = () => {
  const desktop = createDesktopLayout()
  const session = createFileSession({
    read: readFile,
    write: saveFile,
    confirmDiscard: (p) => confirm(`Discard unsaved changes to ${fileName(p)}?`)
  })
  onCleanup(() => session.dispose())
  const tabs = createOpenTabs(session, { files: openFiles, open: openFile, close: closeFile })
  const tree = createFileTreeState(session.path)
  const [drawerOpen, setDrawerOpen] = createSignal(false)
  const [ctxMenu, setCtxMenu] = createSignal<TreeMenuTarget | null>(null)

  /** A file picked in the tree, or asked for elsewhere (a file chip, quick open). Absolute paths. */
  const showFile = (filePath: string) => {
    if (tabs.show(filePath)) setDrawerOpen(drawerAfterOpen(desktop(), drawerOpen()))
  }
  onCleanup(takeOpens(showFile))

  // Follow the thread's shown file: on mount, on a thread switch, and when it changes here or on another device.
  const wanted = createMemo(() => `${threadKey()}\n${openFiles().active ?? ''}`)
  createEffect(on(wanted, () => tabs.follow()))

  /** Another view replaces this panel, and its unsaved edits with it. */
  const switchView = (view: WorkspaceView) => {
    if (view !== 'files' && !session.confirmLeave()) return
    setDrawerOpen(false)
    setWorkspaceView(view)
  }

  const handleKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault()
      void session.save()
    }
  }

  const openCtxMenu = (e: MouseEvent, node: FileNode, rootPath: string) => {
    e.preventDefault()
    const absolute = node.type === 'file' ? `${rootPath}/${node.path}` : undefined
    setCtxMenu({ x: e.clientX, y: e.clientY, node, rootPath, copyPath: absolute })
  }
  const closeCtxMenu = () => setCtxMenu(null)

  onMount(() => {
    document.addEventListener('click', closeCtxMenu)

    wsStore.subscribe(['files'])
    const offChanged = wsStore.on('file.changed', (msg: any) => {
      const changedPath = msg.fullPath || msg.path
      if (!changedPath) return
      const shown = session.path()
      const effect = activeFileEffect(shown, changedPath, msg.kind)
      if (effect === 'clear') session.clear()
      else if (effect === 'reload' && shown && !session.dirty()) void session.load(shown)
      tree.fileChanged(changedPath)
    })
    onCleanup(() => {
      offChanged()
      wsStore.unsubscribe(['files'])
    })
  })

  // Scroll to the open file whenever the tree comes into view.
  createEffect(() => {
    if (drawerOpen()) tree.scrollToActive()
  })

  onCleanup(() => document.removeEventListener('click', closeCtxMenu))

  const hasFile = () => !!session.data() && !!session.path()

  return (
    <>
      <div class="relative flex h-full flex-col overflow-hidden" onKeyDown={handleKeyDown}>
        <FileToolbar
          session={session}
          desktop={desktop()}
          paths={tabs.paths()}
          drawerOpen={drawerOpen()}
          onToggleDrawer={() => setDrawerOpen(!drawerOpen())}
          onSelect={showFile}
          onClose={tabs.close}
          onMove={moveFile}
          onSwitchView={switchView}
        />

        {/* Error, loading, then the file in View or Edit mode. */}
        <div class="min-h-0 flex-1 overflow-hidden" data-testid="file-content">
          <Show when={!session.path() && !session.loading()}>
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
        </div>

        {/* Drawer: over the file on a desktop; over the whole panel on a phone, its header in place of the row. */}
        <Show when={drawerOpen()}>
          <div
            class="absolute inset-x-0 bottom-0 z-20"
            classList={{ 'top-10': desktop(), 'top-0': !desktop() }}
            style={{ background: 'rgba(0,0,0,0.35)', 'backdrop-filter': 'blur(1px)' }}
            onClick={() => setDrawerOpen(false)}
          />
        </Show>
        <div
          class="absolute bottom-0 left-0 z-30 flex flex-col overflow-hidden transition-[transform,visibility] duration-200"
          classList={{ 'top-10 w-[260px]': desktop(), 'top-0 w-[85%] max-w-80': !desktop() }}
          style={{
            background: 'var(--c-bg-raised)',
            'border-right': '1px solid var(--c-border)',
            transform: drawerOpen() ? 'translateX(0)' : 'translateX(-100%)',
            visibility: drawerOpen() ? 'visible' : 'hidden'
          }}
          data-testid="file-drawer"
        >
          <div class="flex h-10 shrink-0 items-center border-b" style={{ 'border-color': 'var(--c-border)' }}>
            <Show when={!desktop()}>
              <button
                class="flex h-full w-11 shrink-0 cursor-pointer items-center justify-center text-sm"
                style={{ color: 'var(--c-text-muted)' }}
                onClick={() => setDrawerOpen(false)}
                aria-label="Close drawer"
              >
                ✕
              </button>
            </Show>
            <span
              class="min-w-0 flex-1 truncate text-[10px] tracking-wider uppercase"
              classList={{ 'pl-3': desktop() }}
              style={{ color: 'var(--c-text-muted)' }}
            >
              Explorer
            </span>
            <Show
              when={desktop()}
              fallback={
                // Unmounted with the drawer, so its menu does not come back open the next time.
                <Show when={drawerOpen()}>
                  <ViewPicker align="right" onSelect={switchView} />
                </Show>
              }
            >
              <button
                class="mr-2 cursor-pointer rounded p-1 text-[14px] transition-colors"
                style={{ color: 'var(--c-text-muted)', background: 'transparent' }}
                onClick={() => setDrawerOpen(false)}
                aria-label="Close drawer"
              >
                ✕
              </button>
            </Show>
          </div>
          <FileTree
            class="min-h-0 flex-1"
            tree={tree}
            activeFilePath={session.path()}
            onSelectFile={showFile}
            onContextMenu={openCtxMenu}
          />
        </div>
      </div>

      <PathNote />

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
