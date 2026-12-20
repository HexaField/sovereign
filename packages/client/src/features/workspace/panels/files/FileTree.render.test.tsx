// @vitest-environment jsdom
// The tree rows: a right click opens the menu with "Copy path" (files), a long press with a finger copies the path,
// a tap still opens the file, and a scroll is not a press.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render } from 'solid-js/web'
import { createSignal } from 'solid-js'
import { FileTree } from './FileTree.js'
import { PathNote } from './copy-path.js'
import { TreeContextMenu, type TreeMenuTarget } from './TreeContextMenu.js'
import type { FileNode } from './api.js'
import type { FileTreeState } from './tree-state.js'

const NODES: FileNode[] = [{ name: 'a.ts', path: 'a.ts', type: 'file', size: 10 }]
const DIR: FileNode = { name: 'src', path: 'src', type: 'directory', children: [] }

let dispose: (() => void) | undefined
let writeText: ReturnType<typeof vi.fn>
beforeEach(() => {
  writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function mount() {
  const selected: string[] = []
  const tree = {
    roots: () => [{ path: '/r', name: 'r' }],
    isRootExpanded: () => true,
    nodesOf: () => [...NODES, DIR],
    isExpanded: () => false,
    toggleDir: () => {},
    toggleRoot: () => {},
    addTreeEl: () => () => {}
  } as unknown as FileTreeState
  const root = document.createElement('div')
  document.body.appendChild(root)
  dispose = render(() => {
    const [menu, setMenu] = createSignal<TreeMenuTarget | null>(null)
    return (
      <>
        <FileTree
          tree={tree}
          activeFilePath={null}
          onSelectFile={(p) => selected.push(p)}
          onContextMenu={(e, node, rootPath) =>
            setMenu({
              x: e.clientX,
              y: e.clientY,
              node,
              rootPath,
              copyPath: node.type === 'file' ? `${rootPath}/${node.path}` : undefined
            })
          }
        />
        {menu() && <TreeContextMenu {...menu()!} onClose={() => setMenu(null)} onRefresh={() => {}} />}
        <PathNote />
      </>
    )
  }, root)
  const row = (path: string) => root.querySelector<HTMLElement>(`[data-tree-path="${path}"]`)!
  return { root, selected, row }
}

const pointer = (type: string, target: EventTarget, x = 10, y = 10, init: PointerEventInit = {}) =>
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, ...init })
  )
const items = () => [...document.querySelectorAll('[data-testid=tree-context-menu] button')].map((b) => b.textContent)

describe('FileTree: copy path', () => {
  it('a right click on a file offers "Copy path" first, and copies the absolute path', async () => {
    const { row } = mount()
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    row('/r/a.ts').dispatchEvent(ev)
    expect(items()).toEqual(['Copy path', 'New File', 'New Folder', 'Rename', 'Delete'])
    ;(document.querySelector('[data-testid=tree-context-menu] button') as HTMLElement).click()
    await new Promise((r) => setTimeout(r, 0))
    expect(writeText).toHaveBeenCalledWith('/r/a.ts')
    expect(document.querySelector('[data-testid=path-note]')!.textContent).toBe('Path copied')
  })

  it('a folder has no "Copy path"', () => {
    const { row } = mount()
    row('/r/src').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    expect(items()).toEqual(['New File', 'New Folder', 'Rename', 'Delete'])
  })

  it('a long press with a finger copies the path and does not open the file or a menu', async () => {
    vi.useFakeTimers()
    const { row, selected } = mount()
    pointer('pointerdown', row('/r/a.ts'), 10, 10, { pointerType: 'touch' })
    vi.advanceTimersByTime(400)
    pointer('pointerup', window, 10, 10, { pointerType: 'touch' })
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    row('/r/a.ts').dispatchEvent(ev)
    row('/r/a.ts').click()
    await vi.advanceTimersByTimeAsync(0)
    expect(ev.defaultPrevented).toBe(true)
    expect(document.querySelector('[data-testid=tree-context-menu]')).toBeNull()
    expect(writeText).toHaveBeenCalledWith('/r/a.ts')
    expect(selected).toEqual([])
    expect(document.querySelector('[data-testid=path-note]')!.textContent).toBe('Path copied')
  })

  it('a tap opens the file and copies nothing; a scroll is not a press', async () => {
    vi.useFakeTimers()
    const { row, selected } = mount()
    pointer('pointerdown', row('/r/a.ts'), 10, 10, { pointerType: 'touch' })
    vi.advanceTimersByTime(100)
    pointer('pointerup', window, 10, 10, { pointerType: 'touch' })
    row('/r/a.ts').click()
    expect(selected).toEqual(['/r/a.ts'])
    pointer('pointerdown', row('/r/a.ts'), 10, 10, { pointerType: 'touch' })
    pointer('pointermove', window, 10, 40, { pointerType: 'touch' })
    vi.advanceTimersByTime(600)
    pointer('pointercancel', window, 10, 40, { pointerType: 'touch' })
    await vi.advanceTimersByTimeAsync(0)
    expect(writeText).not.toHaveBeenCalled()
  })
})
