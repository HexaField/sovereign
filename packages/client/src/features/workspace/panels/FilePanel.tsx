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
 * list together), tree-state, tree-ops (new file / folder, rename, delete, upload) with file-ops (names, targets,
 * texts), FileTree, FileToolbar, FileTabs, FileViewer, MonacoEditor.
 */
import { Component, For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from 'solid-js'
import { Button, Dialog } from '../../../ui/Dialog.js'
import { FilePlusIcon, FolderPlusIcon, UploadIcon } from '../../../ui/icons.js'
import { createDesktopLayout } from '../../../lib/media-query.js'
import { setWorkspaceView, type WorkspaceView } from '../store.js'
import {
  closeFile,
  closeOpenFilesUnder,
  moveFile,
  movedPath,
  openFile,
  openFiles,
  renameOpenFiles,
  takeOpens
} from '../open-files.js'
import { threadKey } from '../../threads/store.js'
import { ViewPicker } from '../ViewPicker.js'
import { wsStore } from '../../../ws/index.js'
import { activeFileEffect } from './file-events.js'
import {
  createEntry,
  deleteEntry,
  existingFiles,
  readFile,
  renameEntry,
  saveFile,
  uploadFiles,
  type FileNode
} from './files/api.js'
import { clashText, deleteText, folderFor, uploadLabel, type TreeEntry } from './files/file-ops.js'
import { createTreeOps } from './files/tree-ops.js'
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

const headerButton =
  'flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--c-hover-bg,rgba(255,255,255,0.06))]'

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
  const ops = createTreeOps({
    roots: tree.roots,
    activePath: session.path,
    namesIn: (f) => tree.namesIn(f.rootPath, f.dir),
    expand: (f) => tree.expandTo(f.rootPath, f.dir),
    changed: tree.fileChanged,
    opened: (p) => showFile(p),
    moved: (from, to) => {
      const shown = session.path()
      const now = shown && movedPath(shown, from, to)
      if (now) session.relocate(now)
      renameOpenFiles(from, to)
    },
    removed: (p) => {
      const shown = session.path()
      if (shown && movedPath(shown, p, p)) session.clear()
      closeOpenFilesUnder(p)
    },
    api: {
      create: createEntry,
      rename: renameEntry,
      remove: deleteEntry,
      existing: existingFiles,
      upload: ({ rootPath, ...rest }, onProgress) => uploadFiles({ project: rootPath, ...rest }, onProgress)
    }
  })
  let picker!: HTMLInputElement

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

  const openCtxMenu = (at: { x: number; y: number }, node: FileNode | null, rootPath: string) => {
    const absolute = node?.type === 'file' ? `${rootPath}/${node.path}` : undefined
    setCtxMenu({ ...at, node, rootPath, copyPath: absolute })
  }
  /** The entry a menu was opened on; a root's own menu has no node. */
  const menuEntry = (m: TreeMenuTarget): TreeEntry =>
    m.node
      ? { rootPath: m.rootPath, path: m.node.path, type: m.node.type }
      : { rootPath: m.rootPath, path: '', type: 'directory' }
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
            <div class="flex shrink-0 items-center gap-0.5 px-1">
              <button
                class={headerButton}
                style={{ color: 'var(--c-text-muted)' }}
                title="New file"
                aria-label="New file"
                data-testid="tree-new-file"
                onClick={() => ops.startCreate('file')}
              >
                <FilePlusIcon class="h-4 w-4" />
              </button>
              <button
                class={headerButton}
                style={{ color: 'var(--c-text-muted)' }}
                title="New folder"
                aria-label="New folder"
                data-testid="tree-new-folder"
                onClick={() => ops.startCreate('directory')}
              >
                <FolderPlusIcon class="h-4 w-4" />
              </button>
              <button
                class={headerButton}
                style={{ color: 'var(--c-text-muted)' }}
                title="Upload"
                aria-label="Upload"
                data-testid="tree-upload"
                onClick={() => picker.click()}
              >
                <UploadIcon class="h-4 w-4" />
              </button>
              <input
                ref={picker}
                type="file"
                multiple
                class="hidden"
                data-testid="tree-upload-input"
                onChange={() => {
                  const files = [...(picker.files ?? [])]
                  picker.value = ''
                  void ops.upload(files)
                }}
              />
            </div>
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
          <For each={ops.uploads()}>
            {(u) => (
              <div
                class="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-[11px]"
                style={{ 'border-color': 'var(--c-border)' }}
                data-testid="tree-upload-status"
              >
                <div class="min-w-0 flex-1">
                  <Show
                    when={u.error}
                    fallback={
                      <>
                        <p class="truncate" style={{ color: 'var(--c-text)' }}>
                          {uploadLabel(u.names, u.loaded, u.total)}
                        </p>
                        <div class="mt-1 h-1 overflow-hidden rounded" style={{ background: 'var(--c-border)' }}>
                          <div
                            class="h-full transition-[width]"
                            style={{
                              width: `${u.total ? Math.round((u.loaded / u.total) * 100) : 0}%`,
                              background: 'var(--c-accent)'
                            }}
                          />
                        </div>
                      </>
                    }
                  >
                    <p style={{ color: 'var(--c-danger, #ef4444)' }} role="alert">
                      {u.error}
                    </p>
                  </Show>
                </div>
                <button
                  class="shrink-0 cursor-pointer rounded px-1 text-[12px]"
                  style={{ color: 'var(--c-text-muted)' }}
                  aria-label={u.error ? 'Dismiss' : 'Cancel upload'}
                  title={u.error ? 'Dismiss' : 'Cancel upload'}
                  onClick={() => ops.dismissUpload(u.id)}
                >
                  ✕
                </button>
              </div>
            )}
          </For>
          <Show when={ops.opError()}>
            <div
              class="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-[11px]"
              style={{ 'border-color': 'var(--c-border)', color: 'var(--c-danger, #ef4444)' }}
              role="alert"
              data-testid="tree-op-error"
            >
              <span class="min-w-0 flex-1">{ops.opError()}</span>
              <button
                class="shrink-0 cursor-pointer rounded px-1 text-[12px]"
                style={{ color: 'var(--c-text-muted)' }}
                aria-label="Dismiss"
                onClick={ops.dismissError}
              >
                ✕
              </button>
            </div>
          </Show>
          <FileTree
            class="min-h-0 flex-1"
            tree={tree}
            ops={ops}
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
            onNew={(type) => ops.startCreate(type, folderFor(menuEntry(menu()), tree.roots()))}
            onRename={() => ops.startRename(menuEntry(menu()))}
            onDelete={() => ops.askDelete(menuEntry(menu()))}
          />
        )}
      </Show>

      <Show when={ops.deleting()} keyed>
        {(entry) => (
          <Dialog title={deleteText(entry).title} onClose={ops.cancelDelete}>
            <p class="text-xs" style={{ color: 'var(--c-text-muted)' }}>
              {deleteText(entry).body}
            </p>
            <div class="flex justify-end gap-2">
              <Button onClick={ops.cancelDelete}>Cancel</Button>
              <Button danger onClick={() => void ops.confirmDelete()}>
                Delete
              </Button>
            </div>
          </Dialog>
        )}
      </Show>

      <Show when={ops.clash()} keyed>
        {(c) => (
          <Dialog title={clashText(c.names).title} onClose={() => ops.resolveClash(null)}>
            <p class="text-xs" style={{ color: 'var(--c-text-muted)' }}>
              {clashText(c.names).body}
            </p>
            <div class="flex justify-end gap-2">
              <Button onClick={() => ops.resolveClash(null)}>Cancel</Button>
              <Button onClick={() => ops.resolveClash('keep')}>Keep both</Button>
              <Button primary onClick={() => ops.resolveClash('replace')}>
                Replace
              </Button>
            </div>
          </Dialog>
        )}
      </Show>
    </>
  )
}

export default FilePanel
