// The file tree: every workspace root, each with its lazily loaded folders, and in place the name box of a new
// file, folder or rename (`tree-ops.ts` holds what is going on).
//
// - A row is picked by a click; F2 renames it and Delete (⌘⌫ on a Mac) asks to delete it.
// - Each row has a "⋯" button for its menu: on hover with a mouse, always with a finger (no right click there).
// - Files dragged in from the computer upload into the folder under the pointer, which lights up.
import { For, Show, createSignal, onCleanup, onMount, type Component } from 'solid-js'
import type { FileNode } from './api.js'
import { copyPath } from './copy-path.js'
import { TOUCH_HOLD_MS, movedPast } from './tab-drag.js'
import { formatBytes } from './file-kind.js'
import { parentOf, renameSelection, type TreeEntry, type TreeFolder } from './file-ops.js'
import type { TreeOps } from './tree-ops.js'
import type { FileTreeState } from './tree-state.js'

const FolderIcon: Component<{ style?: Record<string, string> }> = (props) => (
  <svg
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    style={props.style}
  >
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  </svg>
)

const DocIcon: Component = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
  </svg>
)

interface TreeActions {
  tree: FileTreeState
  ops: TreeOps
  activeFilePath: string | null
  onSelectFile: (absolutePath: string) => void
  /** Open the row's menu at this point of the window. */
  onContextMenu: (at: { x: number; y: number }, node: FileNode | null, rootPath: string) => void
  /** The folder files are dragged over, as `rootPath:dir`; null when none. */
  dropKey?: string | null
}

const folderKey =(f: TreeFolder) => `${f.rootPath}:${f.dir}`

/** The name box of a new entry or a rename: Enter makes it, Escape (or leaving it empty) cancels. */
const NameRow: Component<{
  ops: TreeOps
  depth: number
  type: TreeEntry['type']
  initial: string
}> = (props) => {
  const edit = props.ops.editing()
  let input!: HTMLInputElement
  onMount(() => {
    input.value = props.initial
    input.focus()
    if (props.initial) input.setSelectionRange(...renameSelection(props.initial, props.type))
  })
  const stillMine = () => props.ops.editing() === edit
  const label = () =>
    props.initial ? `Rename ${props.initial}` : props.type === 'file' ? 'New file name' : 'New folder name'
  return (
    <div style={{ 'padding-left': `${props.depth * 14 + 6}px` }} class="py-[2px] pr-1">
      <div class="flex items-center gap-1">
        <span class="w-3 shrink-0" />
        <span class="shrink-0" style={{ color: 'var(--c-text-muted)' }}>
          {props.type === 'directory' ? <FolderIcon /> : <DocIcon />}
        </span>
        <input
          ref={input}
          data-testid="tree-name-input"
          aria-label={label()}
          aria-invalid={!!props.ops.editError()}
          class="min-w-0 flex-1 rounded border px-1 py-[1px] text-[11px] outline-none"
          style={{
            background: 'var(--c-bg)',
            color: 'var(--c-text)',
            'border-color': props.ops.editError() ? 'var(--c-danger, #ef4444)' : 'var(--c-accent)'
          }}
          spellcheck={false}
          autocomplete="off"
          onInput={() => props.ops.clearEditError()}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter') {
              e.preventDefault()
              void props.ops.commit(input.value)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              props.ops.cancelEdit()
            }
          }}
          onBlur={() => {
            if (!stillMine()) return
            const name = input.value.trim()
            if (!name || name === props.initial) props.ops.cancelEdit()
            else void props.ops.commit(name)
          }}
        />
      </div>
      <Show when={props.ops.editError()}>
        <p
          class="mt-0.5 ml-8 text-[10px] leading-tight"
          style={{ color: 'var(--c-danger, #ef4444)' }}
          data-testid="tree-name-error"
          role="alert"
        >
          {props.ops.editError()}
        </p>
      </Show>
    </div>
  )
}

/** The name box of a new entry, when one is being made in `folder`. */
const NewEntryRow: Component<{ ops: TreeOps; folder: TreeFolder; depth: number }> = (props) => {
  const edit = () => {
    const e = props.ops.editing()
    return e?.kind === 'create' && folderKey(e.folder) === folderKey(props.folder) ? e : null
  }
  return (
    <Show when={edit()} keyed>
      {(e) => <NameRow ops={props.ops} depth={props.depth} type={e.type} initial="" />}
    </Show>
  )
}

const TreeNodeItem: Component<TreeActions & { node: FileNode; depth: number; rootPath: string }> = (props) => {
  const isDir = () => props.node.type === 'directory'
  const isExpanded = () => props.tree.isExpanded(props.rootPath, props.node.path)
  const fullPath = () => `${props.rootPath}/${props.node.path}`
  const isActive = () => props.activeFilePath === fullPath()
  const indent = () => props.depth * 14 + 6
  const entry = (): TreeEntry => ({ rootPath: props.rootPath, path: props.node.path, type: props.node.type })
  const isSelected = () => {
    const s = props.ops.selected()
    return !!s && s.rootPath === props.rootPath && s.path === props.node.path
  }
  const renaming = () => {
    const e = props.ops.editing()
    return e?.kind === 'rename' && e.entry.rootPath === props.rootPath && e.entry.path === props.node.path
  }
  const dropDir = () => (isDir() ? props.node.path : parentOf(props.node.path))
  const isDropTarget = () => isDir() && props.dropKey === `${props.rootPath}:${props.node.path}`
  const openMenu = (el: HTMLElement) => {
    const r = el.getBoundingClientRect()
    props.ops.select(entry())
    props.onContextMenu({ x: r.right, y: r.bottom }, props.node, props.rootPath)
  }

  // A finger that rests on a file for the hold time copies its path. A move past the drag threshold (a scroll) or
  // a lifted finger before then is no long press; the click that follows a long press opens nothing.
  let touching = false
  let longPressed = false
  let hold: ReturnType<typeof setTimeout> | undefined
  const endPress = () => {
    clearTimeout(hold)
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', endPress)
    window.removeEventListener('pointercancel', endPress)
  }
  let startX = 0
  let startY = 0
  const onMove = (ev: PointerEvent) => {
    if (movedPast(startX, startY, ev.clientX, ev.clientY)) endPress()
  }
  const press = (e: PointerEvent) => {
    touching = e.pointerType === 'touch'
    longPressed = false
    if (!touching || isDir() || e.button !== 0) return
    startX = e.clientX
    startY = e.clientY
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', endPress)
    window.addEventListener('pointercancel', endPress)
    hold = setTimeout(() => {
      longPressed = true
      void copyPath(fullPath())
      endPress()
    }, TOUCH_HOLD_MS)
  }
  onCleanup(endPress)

  return (
    <>
      <Show
        when={!renaming()}
        fallback={<NameRow ops={props.ops} depth={props.depth} type={props.node.type} initial={props.node.name} />}
      >
        <div
          class="group flex items-center rounded"
          style={{
            background: isDropTarget()
              ? 'color-mix(in srgb, var(--c-accent) 18%, transparent)'
              : isActive() || isSelected()
                ? 'var(--c-hover-bg, rgba(255,255,255,0.06))'
                : 'transparent',
            'box-shadow': isDropTarget() ? 'inset 0 0 0 1px var(--c-accent)' : 'none'
          }}
          data-drop-root={props.rootPath}
          data-drop-dir={dropDir()}
          data-drop-target={isDropTarget() ? '' : undefined}
        >
          <button
            class="flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-[3px] text-left text-[11px] transition-colors select-none"
            style={{
              '-webkit-touch-callout': 'none',
              'padding-left': `${indent()}px`,
              color: isActive() ? 'var(--c-accent)' : 'var(--c-text)',
              background: 'transparent'
            }}
            data-tree-path={fullPath()}
            aria-selected={isSelected()}
            onPointerDown={press}
            onClick={() => {
              if (longPressed) {
                longPressed = false
                return
              }
              props.ops.select(entry())
              if (isDir()) props.tree.toggleDir(props.node.path, props.rootPath)
              else props.onSelectFile(fullPath())
            }}
            onKeyDown={(e) => {
              if (e.key === 'F2') {
                e.preventDefault()
                props.ops.startRename(entry())
              } else if (e.key === 'Delete' || (e.key === 'Backspace' && e.metaKey)) {
                e.preventDefault()
                props.ops.askDelete(entry())
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              // A touch long press (Android fires `contextmenu` for it) copies; it does not open the menu.
              if (touching) return
              props.ops.select(entry())
              props.onContextMenu({ x: e.clientX, y: e.clientY }, props.node, props.rootPath)
            }}
          >
            <Show when={isDir()} fallback={<span class="w-3 shrink-0" />}>
              <span class="w-3 shrink-0 text-center text-[9px]" style={{ color: 'var(--c-text-muted)' }}>
                {isExpanded() ? '▾' : '▸'}
              </span>
            </Show>
            <span class="shrink-0" style={{ color: 'var(--c-text-muted)' }}>
              {isDir() ? <FolderIcon /> : <DocIcon />}
            </span>
            <span class="truncate">{props.node.name}</span>
            <Show when={!isDir() && props.node.size}>
              <span class="ml-auto shrink-0 text-[8px]" style={{ color: 'var(--c-text-muted)' }}>
                {formatBytes(props.node.size!)}
              </span>
            </Show>
          </button>
          {/* Native listener: the panel closes its menu on a document click, which a delegated one would reach first. */}
          <button
            class="mr-0.5 flex h-5 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-[13px] leading-none opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
            style={{ color: 'var(--c-text-muted)', background: 'transparent' }}
            aria-label={`More actions for ${props.node.name}`}
            data-testid="tree-row-more"
            on:click={(e) => {
              e.stopPropagation()
              openMenu(e.currentTarget as HTMLElement)
            }}
          >
            ⋯
          </button>
        </div>
      </Show>
      <Show when={isDir() && isExpanded()}>
        <NewEntryRow
          ops={props.ops}
          folder={{ rootPath: props.rootPath, dir: props.node.path }}
          depth={props.depth + 1}
        />
        <For each={props.node.children ?? []}>
          {(child) => <TreeNodeItem {...props} node={child} depth={props.depth + 1} />}
        </For>
      </Show>
    </>
  )
}

export const FileTree: Component<Omit<TreeActions, 'dropKey'> & { class?: string }> = (props) => {
  // The folder that files dragged in from the computer would upload into.
  const [dropKey, setDropKey] = createSignal<string | null>(null)
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files')
  /** The folder under the pointer: a folder row, a file row's folder, a root; below the rows, the first root. */
  const folderAt = (target: EventTarget | null): TreeFolder | null => {
    const el = (target as Element | null)?.closest?.<HTMLElement>('[data-drop-root]')
    if (el) return { rootPath: el.dataset.dropRoot!, dir: el.dataset.dropDir ?? '' }
    const first = props.tree.roots()[0]
    return first ? { rootPath: first.path, dir: '' } : null
  }
  const item = {
    tree: props.tree,
    ops: props.ops,
    onSelectFile: props.onSelectFile,
    onContextMenu: props.onContextMenu
  }

  return (
    <div
      class={`overflow-y-auto ${props.class ?? ''}`}
      ref={(el) => onCleanup(props.tree.addTreeEl(el))}
      data-testid="file-tree"
      onDragOver={(e) => {
        if (!hasFiles(e)) return
        const folder = folderAt(e.target)
        if (!folder) return
        e.preventDefault()
        e.dataTransfer!.dropEffect = 'copy'
        setDropKey(folderKey(folder))
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropKey(null)
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        setDropKey(null)
        const folder = folderAt(e.target)
        const files = [...(e.dataTransfer?.files ?? [])]
        if (folder && files.length) void props.ops.upload(files, folder)
      }}
    >
      <Show
        when={props.tree.roots().length > 0}
        fallback={
          <p class="px-3 py-4 text-center text-xs" style={{ color: 'var(--c-text-muted)' }}>
            No workspaces configured
          </p>
        }
      >
        <For each={props.tree.roots()}>
          {(root) => {
            const rootExpanded = () => props.tree.isRootExpanded(root.path)
            const rootNodes = () => props.tree.nodesOf(root.path)
            const rootEntry = (): TreeEntry => ({ rootPath: root.path, path: '', type: 'directory' })
            const isDropTarget = () => dropKey() === `${root.path}:`
            const creatingHere = () => {
              const e = props.ops.editing()
              return e?.kind === 'create' && folderKey(e.folder) === `${root.path}:`
            }
            const isSelected = () => {
              const s = props.ops.selected()
              return !!s && s.rootPath === root.path && s.path === ''
            }
            return (
              <div
                data-drop-root={root.path}
                data-drop-dir=""
                data-drop-target={isDropTarget() ? '' : undefined}
                style={{
                  background: isDropTarget() ? 'color-mix(in srgb, var(--c-accent) 10%, transparent)' : 'transparent',
                  'box-shadow': isDropTarget() ? 'inset 0 0 0 1px var(--c-accent)' : 'none'
                }}
              >
                {/* Root header */}
                <button
                  class="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] font-semibold transition-colors"
                  style={{
                    color: 'var(--c-text-heading, var(--c-text))',
                    background: isSelected() ? 'var(--c-hover-bg, rgba(255,255,255,0.06))' : 'transparent',
                    'border-bottom': rootExpanded() ? '1px solid var(--c-border)' : 'none'
                  }}
                  data-tree-root={root.path}
                  onClick={() => {
                    props.ops.select(rootEntry())
                    void props.tree.toggleRoot(root.path)
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    props.ops.select(rootEntry())
                    props.onContextMenu({ x: e.clientX, y: e.clientY }, null, root.path)
                  }}
                >
                  <span class="w-3 shrink-0 text-center text-[9px]" style={{ color: 'var(--c-text-muted)' }}>
                    {rootExpanded() ? '▾' : '▸'}
                  </span>
                  <FolderIcon style={{ color: 'var(--c-text-muted)' }} />
                  <span class="truncate">{root.name}</span>
                </button>
                {/* Root tree contents */}
                <Show when={rootExpanded()}>
                  <NewEntryRow ops={props.ops} folder={{ rootPath: root.path, dir: '' }} depth={1} />
                  <Show
                    when={rootNodes().length > 0}
                    fallback={
                      <Show when={!creatingHere()}>
                        <p class="px-3 py-2 text-center text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                          Empty directory
                        </p>
                      </Show>
                    }
                  >
                    <For each={rootNodes()}>
                      {(node) => (
                        <TreeNodeItem
                          {...item}
                          activeFilePath={props.activeFilePath}
                          dropKey={dropKey()}
                          node={node}
                          depth={1}
                          rootPath={root.path}
                        />
                      )}
                    </For>
                  </Show>
                </Show>
              </div>
            )
          }}
        </For>
      </Show>
    </div>
  )
}
