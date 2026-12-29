// @vitest-environment jsdom
// The file view's header row on a desktop: the view picker is its right-most item, after the actions. On a phone
// the picker is not in the row (it sits in the file drawer).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { setWorkspaceView, workspaceView } from '../../store.js'
import { FileToolbar } from './FileToolbar.js'

let dispose: (() => void) | undefined
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  ;(globalThis as { CSS?: unknown }).CSS ??= { escape: (s: string) => s }
  setWorkspaceView('files')
})
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

const session = {
  path: () => '/r/a.ts',
  data: () => ({ content: 'x', binary: false }),
  loading: () => false,
  dirty: () => false,
  saving: () => false,
  mode: () => 'view',
  setMode: () => {},
  save: async () => {}
}

function mount(desktop: boolean) {
  const switched: string[] = []
  const root = document.createElement('div')
  root.style.position = 'relative'
  document.body.appendChild(root)
  dispose = render(
    () => (
      <FileToolbar
        session={session as never}
        desktop={desktop}
        paths={['/r/a.ts', '/r/b.ts']}
        drawerOpen={false}
        onToggleDrawer={() => {}}
        onSelect={() => {}}
        onClose={() => {}}
        onMove={() => {}}
        onSwitchView={(v) => switched.push(v)}
      />
    ),
    root
  )
  return { root, switched }
}

describe('FileToolbar view picker', () => {
  it('desktop: the picker is the last item of the header row, after the actions', () => {
    const { root } = mount(true)
    const header = root.querySelector('[data-testid="file-header"]')!
    const picker = header.querySelector('[data-testid="view-picker"]')
    expect(picker).not.toBeNull()
    const actions = header.querySelector('[data-testid="file-actions"]')!
    expect(actions.compareDocumentPosition(picker!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const lastChild = header.lastElementChild!
    expect(lastChild.contains(picker)).toBe(true)
    expect(picker!.textContent).toContain('Files')
  })

  it('desktop: choosing Review calls onSwitchView', () => {
    const { root, switched } = mount(true)
    root.querySelector<HTMLElement>('[data-testid="view-picker"]')!.click()
    const items = [...root.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    expect(items.map((i) => i.textContent)).toEqual(['Files', 'Review'])
    items[1].click()
    expect(switched).toEqual(['review'])
    expect(workspaceView()).toBe('files')
  })

  it('phone: the header row has no picker', () => {
    const { root } = mount(false)
    expect(root.querySelector('[data-testid="view-picker"]')).toBeNull()
  })
})
