// The file panel's one context menu: on a tree row it offers Copy path (files), New file, New folder, Rename and
// Delete; on an open-file tab (`only: 'copy'`) just Copy path. The panel does the work (`tree-ops.ts`).
import { Show, createSignal, onMount, type Component } from 'solid-js'
import type { FileNode } from './api.js'
import { copyPath } from './copy-path.js'

export interface TreeMenuTarget {
  x: number
  y: number
  node: FileNode | null
  rootPath: string
  /** The absolute path "Copy path" copies; no item without it. */
  copyPath?: string
  /** Show only "Copy path" (the tab menu). */
  only?: 'copy'
}

export interface TreeMenuActions {
  onClose: () => void
  onNew?: (type: 'file' | 'directory') => void
  onRename?: () => void
  onDelete?: () => void
}

const itemClass = 'flex w-full items-center px-3 py-1.5 text-left text-xs transition-colors hover:brightness-125'
/** Kept this far from the window's edges. */
const MARGIN = 8

export const TreeContextMenu: Component<TreeMenuTarget & TreeMenuActions> = (props) => {
  // Opened near an edge (a row's "⋯" on a phone, a click low on the screen), the menu moves to stay in view.
  const [shift, setShift] = createSignal({ x: 0, y: 0 })
  let el!: HTMLDivElement
  onMount(() => {
    const r = el.getBoundingClientRect()
    setShift({
      x: Math.min(0, window.innerWidth - MARGIN - r.right),
      y: Math.min(0, window.innerHeight - MARGIN - r.bottom)
    })
  })
  // The action runs first: closing unmounts the menu, and its target with it.
  const run = (action?: () => void) => () => {
    action?.()
    props.onClose()
  }
  const item = { color: 'var(--c-text)', background: 'transparent' }

  return (
    <div
      ref={el}
      class="fixed z-[999] min-w-[140px] overflow-hidden rounded-lg py-1 shadow-xl"
      style={{
        left: `${Math.max(MARGIN, props.x + shift().x)}px`,
        top: `${Math.max(MARGIN, props.y + shift().y)}px`,
        background: 'var(--c-menu-bg, var(--c-bg-raised))',
        border: '1px solid var(--c-border-strong, var(--c-border))'
      }}
      data-testid="tree-context-menu"
      onClick={(e) => e.stopPropagation()}
    >
      <Show when={props.copyPath}>
        {(path) => (
          <button class={itemClass} style={item} onClick={run(() => void copyPath(path()))}>
            Copy path
          </button>
        )}
      </Show>
      <Show when={props.only !== 'copy'}>
        <Show when={props.copyPath}>
          <div style={{ height: '1px', background: 'var(--c-border)', margin: '2px 0' }} />
        </Show>
        <button class={itemClass} style={item} onClick={run(() => props.onNew?.('file'))}>
          New file
        </button>
        <button class={itemClass} style={item} onClick={run(() => props.onNew?.('directory'))}>
          New folder
        </button>
        <Show when={props.node}>
          <div style={{ height: '1px', background: 'var(--c-border)', margin: '2px 0' }} />
          <button class={itemClass} style={item} onClick={run(props.onRename)}>
            Rename
          </button>
          <button
            class={itemClass}
            style={{ color: 'var(--c-danger, #ef4444)', background: 'transparent' }}
            onClick={run(props.onDelete)}
          >
            Delete
          </button>
        </Show>
      </Show>
    </div>
  )
}
