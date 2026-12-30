// @vitest-environment jsdom
// The tree rows: a right click or the row's "⋯" opens the menu with "Copy path" (files), a long press with a finger
// copies the path, a tap still opens the file, and a scroll is not a press. New file, rename and delete happen in
// place; files dragged in light up the folder they would land in.

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render } from 'solid-js/web'
import { createSignal } from 'solid-js'
import { FileTree } from './FileTree.js'
import { PathNote } from './copy-path.js'
import { TreeContextMenu, type TreeMenuTarget } from './TreeContextMenu.js'
import { createTreeOps, type TreeOpsApi } from './tree-ops.js'
import { folderFor } from './file-ops.js'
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
  const roots = () => [{ id: 'r', path: '/r', name: 'r' }]
  const tree = {
    roots,
    isRootExpanded: () => true,
    nodesOf: () => [...NODES, DIR],
    isExpanded: () => false,
    toggleDir: () => {},
    toggleRoot: () => {},
    addTreeEl: () => () => {}
  } as unknown as FileTreeState
  const api = {
    create: vi.fn(async () => null),
    rename: vi.fn(async () => null),
    remove: vi.fn(async () => null),
    existing: vi.fn(async () => []),
    upload: vi.fn((_req: Parameters<TreeOpsApi['upload']>[0], _onProgress: unknown) => ({
      done: new Promise(() => {}),
      abort: () => {}
    }))
  } satisfies Record<keyof TreeOpsApi, unknown>
  const root = document.createElement('div')
  document.body.appendChild(root)
  let ops!: ReturnType<typeof createTreeOps>
  dispose = render(() => {
    ops = createTreeOps({
      roots,
      activePath: () => null,
      namesIn: (f) => (f.dir ? [] : ['a.ts', 'src']),
      expand: () => {},
      changed: () => {},
      opened: () => {},
      moved: () => {},
      removed: () => {},
      api: api as unknown as TreeOpsApi
    })
    const [menu, setMenu] = createSignal<TreeMenuTarget | null>(null)
    const entry = (m: TreeMenuTarget) => ({
      rootPath: m.rootPath,
      path: m.node?.path ?? '',
      type: m.node?.type ?? ('directory' as const)
    })
    return (
      <>
        <FileTree
          tree={tree}
          ops={ops}
          activeFilePath={null}
          onSelectFile={(p) => selected.push(p)}
          onContextMenu={(at, node, rootPath) =>
            setMenu({
              ...at,
              node,
              rootPath,
              copyPath: node?.type === 'file' ? `${rootPath}/${node.path}` : undefined
            })
          }
        />
        {menu() && (
          <TreeContextMenu
            {...menu()!}
            onClose={() => setMenu(null)}
            onNew={(type) => ops.startCreate(type, folderFor(entry(menu()!), roots()))}
            onRename={() => ops.startRename(entry(menu()!))}
            onDelete={() => ops.askDelete(entry(menu()!))}
          />
        )}
        <PathNote />
      </>
    )
  }, root)
  const row = (path: string) => root.querySelector<HTMLElement>(`[data-tree-path="${path}"]`)!
  return { root, selected, row, api, ops }
}

const pointer = (type: string, target: EventTarget, x = 10, y = 10, init: PointerEventInit = {}) =>
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0, ...init })
  )
const menuButtons = () => [...document.querySelectorAll<HTMLElement>('[data-testid=tree-context-menu] button')]
const items = () => menuButtons().map((b) => b.textContent)
const menuItem = (text: string) => menuButtons().find((b) => b.textContent === text)!
const rightClick = (el: HTMLElement) =>
  el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
const nameInput = () => document.querySelector<HTMLInputElement>('[data-testid=tree-name-input]')
const key = (el: HTMLElement, k: string, init: KeyboardEventInit = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }))
const type = (text: string) => {
  const input = nameInput()!
  input.value = text
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
}
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('FileTree: copy path', () => {
  it('a right click on a file offers "Copy path" first, and copies the absolute path', async () => {
    const { row } = mount()
    rightClick(row('/r/a.ts'))
    expect(items()).toEqual(['Copy path', 'New file', 'New folder', 'Rename', 'Delete'])
    menuItem('Copy path').click()
    await tick()
    expect(writeText).toHaveBeenCalledWith('/r/a.ts')
    expect(document.querySelector('[data-testid=path-note]')!.textContent).toBe('Path copied')
  })

  it('a folder has no "Copy path"; a root has only New file and New folder', () => {
    const { row, root } = mount()
    rightClick(row('/r/src'))
    expect(items()).toEqual(['New file', 'New folder', 'Rename', 'Delete'])
    menuItem('New file').click()
    rightClick(root.querySelector<HTMLElement>('[data-tree-root="/r"]')!)
    expect(items()).toEqual(['New file', 'New folder'])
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

describe('FileTree: new file, rename and delete in place', () => {
  it('the row’s "⋯" opens its menu (the way in on a phone)', () => {
    const { root } = mount()
    const more = root.querySelector<HTMLElement>('[aria-label="More actions for a.ts"]')!
    more.click()
    expect(items()).toEqual(['Copy path', 'New file', 'New folder', 'Rename', 'Delete'])
  })

  it('New file shows a name box: a taken name is refused in place, Escape cancels, Enter makes it', async () => {
    const { row, api } = mount()
    rightClick(row('/r/a.ts'))
    menuItem('New file').click()
    expect(document.activeElement).toBe(nameInput())
    type('a.ts')
    key(nameInput()!, 'Enter')
    await tick()
    expect(document.querySelector('[data-testid=tree-name-error]')!.textContent).toBe('“a.ts” already exists')
    expect(nameInput()!.getAttribute('aria-invalid')).toBe('true')
    type('b.ts')
    expect(document.querySelector('[data-testid=tree-name-error]')).toBeNull()
    key(nameInput()!, 'Escape')
    expect(nameInput()).toBeNull()
    expect(api.create).not.toHaveBeenCalled()

    rightClick(row('/r/a.ts'))
    menuItem('New folder').click()
    type('lib')
    key(nameInput()!, 'Enter')
    await tick()
    expect(api.create).toHaveBeenCalledWith('/r', 'lib', 'directory')
    expect(nameInput()).toBeNull()
  })

  it('F2 renames in place with the name before the extension picked; Enter renames', async () => {
    const { row, api } = mount()
    key(row('/r/a.ts'), 'F2')
    const input = nameInput()!
    expect(input.value).toBe('a.ts')
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 1])
    expect(row('/r/a.ts')).toBeNull()
    type('b.ts')
    key(input, 'Enter')
    await tick()
    expect(api.rename).toHaveBeenCalledWith('/r', 'a.ts', 'b.ts')
  })

  it('the Delete key and the menu ask to delete the row', () => {
    const { row, ops } = mount()
    key(row('/r/a.ts'), 'Delete')
    expect(ops.deleting()).toEqual({ rootPath: '/r', path: 'a.ts', type: 'file' })
    ops.cancelDelete()
    rightClick(row('/r/src'))
    menuItem('Delete').click()
    expect(ops.deleting()).toEqual({ rootPath: '/r', path: 'src', type: 'directory' })
  })
})

describe('FileTree: files dragged in', () => {
  const drag = (type: string, target: HTMLElement, files: File[] = []) => {
    const ev = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } })
    target.dispatchEvent(ev)
    return ev
  }

  it('light up the folder under the pointer (a file row’s folder is its parent) and upload into it on drop', async () => {
    const { row, root, api } = mount()
    const over = drag('dragover', row('/r/src'))
    expect(over.defaultPrevented).toBe(true)
    expect(root.querySelectorAll('[data-drop-target]').length).toBe(1)
    expect(row('/r/src').parentElement!.hasAttribute('data-drop-target')).toBe(true)

    drag('dragover', row('/r/a.ts'))
    expect(row('/r/src').parentElement!.hasAttribute('data-drop-target')).toBe(false)
    expect(root.querySelector('[data-drop-root="/r"][data-drop-dir=""]')!.hasAttribute('data-drop-target')).toBe(true)

    const file = new File(['hi'], 'hi.txt')
    drag('drop', row('/r/src'), [file])
    await tick()
    expect(root.querySelectorAll('[data-drop-target]').length).toBe(0)
    expect(api.upload).toHaveBeenCalledTimes(1)
    expect(api.upload.mock.calls[0]![0]).toMatchObject({ rootPath: '/r', dir: 'src', files: [file], clash: 'refuse' })
  })

  it('ignores a drag of anything but files', () => {
    const { row, root } = mount()
    const ev = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['text/plain'], files: [] } })
    row('/r/src').dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(root.querySelectorAll('[data-drop-target]').length).toBe(0)
  })
})
