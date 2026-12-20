// The file panel's one context menu: on a tree row it offers Copy path (files), new file or folder, rename and
// delete; on an open-file tab (`only: 'copy'`) just Copy path.
import { Show, type Component } from 'solid-js'
import { createEntry, deleteEntry, renameEntry, type FileNode } from './api.js'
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

const itemClass = 'flex w-full items-center px-3 py-1.5 text-left text-xs transition-colors hover:brightness-125'

export const TreeContextMenu: Component<TreeMenuTarget & { onClose: () => void; onRefresh: () => void }> = (props) => {
  const done = () => {
    props.onRefresh()
    props.onClose()
  }

  const handleCreate = async (type: 'file' | 'directory') => {
    const name = prompt(`New ${type === 'file' ? 'file' : 'folder'} name:`)
    if (!name) return props.onClose()
    const parentDir = props.node?.type === 'directory' ? props.node.path : ''
    await createEntry(props.rootPath, `${parentDir}/${name}`, type)
    done()
  }

  const handleRename = async () => {
    if (!props.node) return props.onClose()
    const newName = prompt('Rename to:', props.node.name)
    if (!newName || newName === props.node.name) return props.onClose()
    await renameEntry(props.rootPath, props.node.path, newName)
    done()
  }

  const handleDelete = async () => {
    if (!props.node) return props.onClose()
    if (!confirm(`Delete "${props.node.name}"?`)) return props.onClose()
    await deleteEntry(props.rootPath, props.node.path)
    done()
  }

  return (
    <div
      class="fixed z-[999] min-w-[140px] overflow-hidden rounded-lg py-1 shadow-xl"
      style={{
        left: `${props.x}px`,
        top: `${props.y}px`,
        background: 'var(--c-menu-bg, var(--c-bg-raised))',
        border: '1px solid var(--c-border-strong, var(--c-border))'
      }}
      data-testid="tree-context-menu"
      onClick={(e) => e.stopPropagation()}
    >
      <Show when={props.copyPath}>
        {(path) => (
          <button
            class={itemClass}
            style={{ color: 'var(--c-text)', background: 'transparent' }}
            onClick={() => {
              void copyPath(path())
              props.onClose()
            }}
          >
            Copy path
          </button>
        )}
      </Show>
      <Show when={props.only !== 'copy'}>
        <Show when={props.copyPath}>
          <div style={{ height: '1px', background: 'var(--c-border)', margin: '2px 0' }} />
        </Show>
        <button
          class={itemClass}
          style={{ color: 'var(--c-text)', background: 'transparent' }}
          onClick={() => handleCreate('file')}
        >
          New File
        </button>
        <button
          class={itemClass}
          style={{ color: 'var(--c-text)', background: 'transparent' }}
          onClick={() => handleCreate('directory')}
        >
          New Folder
        </button>
        <Show when={props.node}>
          <div style={{ height: '1px', background: 'var(--c-border)', margin: '2px 0' }} />
          <button
            class={itemClass}
            style={{ color: 'var(--c-text)', background: 'transparent' }}
            onClick={handleRename}
          >
            Rename
          </button>
          <button
            class={itemClass}
            style={{ color: 'var(--c-danger, #ef4444)', background: 'transparent' }}
            onClick={handleDelete}
          >
            Delete
          </button>
        </Show>
      </Show>
    </div>
  )
}
