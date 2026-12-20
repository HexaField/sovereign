// The file tree: every workspace root, each with its lazily loaded folders.
import { For, Show, onCleanup, type Component } from 'solid-js'
import type { FileNode } from './api.js'
import { copyPath } from './copy-path.js'
import { TOUCH_HOLD_MS, movedPast } from './tab-drag.js'
import { formatBytes } from './file-kind.js'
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
  activeFilePath: string | null
  onSelectFile: (absolutePath: string) => void
  onContextMenu: (e: MouseEvent, node: FileNode, rootPath: string) => void
}

const TreeNodeItem: Component<TreeActions & { node: FileNode; depth: number; rootPath: string }> = (props) => {
  const isDir = () => props.node.type === 'directory'
  const isExpanded = () => props.tree.isExpanded(props.rootPath, props.node.path)
  const fullPath = () => `${props.rootPath}/${props.node.path}`
  const isActive = () => props.activeFilePath === fullPath()
  const indent = () => props.depth * 14 + 6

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
      <button
        class="flex w-full items-center gap-1 rounded px-1 py-[3px] text-left text-[11px] transition-colors select-none"
        style={{
          '-webkit-touch-callout': 'none',
          'padding-left': `${indent()}px`,
          color: isActive() ? 'var(--c-accent)' : 'var(--c-text)',
          background: isActive() ? 'var(--c-hover-bg, rgba(255,255,255,0.06))' : 'transparent'
        }}
        data-tree-path={fullPath()}
        onPointerDown={press}
        onClick={() => {
          if (longPressed) {
            longPressed = false
            return
          }
          if (isDir()) props.tree.toggleDir(props.node.path, props.rootPath)
          else props.onSelectFile(fullPath())
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          // A touch long press (Android fires `contextmenu` for it) copies; it does not open the menu.
          if (!touching) props.onContextMenu(e, props.node, props.rootPath)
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
      <Show when={isDir() && isExpanded()}>
        <For each={props.node.children ?? []}>
          {(child) => <TreeNodeItem {...props} node={child} depth={props.depth + 1} />}
        </For>
      </Show>
    </>
  )
}

export const FileTree: Component<TreeActions & { class?: string }> = (props) => (
  <div class={`overflow-y-auto ${props.class ?? ''}`} ref={(el) => onCleanup(props.tree.addTreeEl(el))}>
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
          return (
            <div>
              {/* Root header */}
              <button
                class="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-[11px] font-semibold transition-colors"
                style={{
                  color: 'var(--c-text-heading, var(--c-text))',
                  background: 'transparent',
                  'border-bottom': rootExpanded() ? '1px solid var(--c-border)' : 'none'
                }}
                onClick={() => props.tree.toggleRoot(root.path)}
              >
                <span class="w-3 shrink-0 text-center text-[9px]" style={{ color: 'var(--c-text-muted)' }}>
                  {rootExpanded() ? '▾' : '▸'}
                </span>
                <FolderIcon style={{ color: 'var(--c-text-muted)' }} />
                <span class="truncate">{root.name}</span>
              </button>
              {/* Root tree contents */}
              <Show when={rootExpanded()}>
                <Show
                  when={rootNodes().length > 0}
                  fallback={
                    <p class="px-3 py-2 text-center text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                      Empty directory
                    </p>
                  }
                >
                  <For each={rootNodes()}>
                    {(node) => (
                      <TreeNodeItem
                        tree={props.tree}
                        activeFilePath={props.activeFilePath}
                        onSelectFile={props.onSelectFile}
                        onContextMenu={props.onContextMenu}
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
