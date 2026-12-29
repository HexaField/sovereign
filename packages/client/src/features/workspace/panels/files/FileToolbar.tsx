// The file view's one header row: the drawer button, the open files, and the shown file's actions (download,
// View/Edit, Save) — in the row on a desktop, behind one button on a phone. On a desktop the view picker
// (Files / Review) is the row's right-most item; on a phone it sits in the file drawer's header.
import { Show, createSignal, type Component, type JSX } from 'solid-js'
import { FilesIcon } from '../../../../ui/icons.js'
import { FileTabs } from './FileTabs.js'
import { ViewPicker } from '../../ViewPicker.js'
import type { WorkspaceView } from '../../store.js'
import { fileViewUrl } from '../../../../lib/file-view.js'
import { fileName } from './file-kind.js'
import type { FileData } from './api.js'
import type { FileSession } from './session.js'

/** A binary file downloads from the server; a text file downloads the draft on screen. */
function download(path: string, fd: FileData): void {
  const url = fd.binary ? fileViewUrl(path) : URL.createObjectURL(new Blob([fd.content], { type: 'text/plain' }))
  const a = document.createElement('a')
  a.href = url
  a.download = fileName(path)
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  if (!fd.binary) URL.revokeObjectURL(url)
}

/** What can be done with the file on screen, shared by the desktop buttons and the phone's menu. */
function fileActions(s: FileSession) {
  const ready = () => !!s.data() && !!s.path() && !s.loading()
  return {
    ready,
    download: () => {
      const path = s.path()
      const data = s.data()
      if (path && data) download(path, data)
    },
    canSave: () => ready() && s.dirty() && !s.saving()
  }
}

const modeButton = (active: boolean) => ({
  background: active ? 'var(--c-accent)' : 'transparent',
  color: active ? '#fff' : 'var(--c-text-muted)'
})

const DesktopActions: Component<{ session: FileSession }> = (props) => {
  const s = props.session
  const actions = fileActions(s)
  return (
    <div
      class="flex shrink-0 items-center gap-1.5 border-l px-2"
      style={{ 'border-color': 'var(--c-border)' }}
      data-testid="file-actions"
    >
      <button
        class="cursor-pointer rounded px-2 py-1 text-[10px] transition-colors hover:brightness-125 disabled:cursor-default disabled:opacity-40"
        style={{ color: 'var(--c-text-muted)', border: '1px solid var(--c-border)', background: 'transparent' }}
        onClick={actions.download}
        disabled={!actions.ready()}
        title="Download file"
        aria-label="Download file"
      >
        ⬇
      </button>

      <div class="flex overflow-hidden rounded" style={{ border: '1px solid var(--c-border)' }}>
        <button
          class="cursor-pointer px-2.5 py-1 text-[10px] transition-colors disabled:cursor-default disabled:opacity-40"
          style={modeButton(s.mode() === 'view')}
          onClick={() => s.setMode('view')}
          disabled={!actions.ready()}
        >
          View
        </button>
        <button
          class="cursor-pointer px-2.5 py-1 text-[10px] transition-colors disabled:cursor-default disabled:opacity-40"
          style={modeButton(s.mode() === 'edit')}
          onClick={() => s.setMode('edit')}
          disabled={!actions.ready()}
        >
          Edit
        </button>
      </div>

      <Show when={s.mode() === 'edit'}>
        <button
          class="cursor-pointer rounded px-2.5 py-1 text-[10px] whitespace-nowrap transition-colors"
          style={{
            background: s.dirty() ? 'var(--c-accent)' : 'var(--c-bg-secondary, var(--c-bg-raised))',
            color: s.dirty() ? '#fff' : 'var(--c-text-muted)'
          }}
          onClick={() => void s.save()}
          disabled={!actions.canSave()}
        >
          {s.saving() ? 'Saving…' : '⌘S Save'}
        </button>
      </Show>
    </div>
  )
}

const MenuItem: Component<{
  onPick: () => void
  /** Set for a choice of one (the view mode): whether this is the one in force. */
  checked?: boolean
  disabled?: boolean
  children: JSX.Element
}> = (props) => (
  <button
    class="flex w-full cursor-pointer items-center justify-between px-3 py-2.5 text-left text-sm disabled:cursor-default disabled:opacity-40"
    style={{ color: 'var(--c-text)', background: props.checked ? 'var(--c-bg-hover)' : 'transparent' }}
    role={props.checked === undefined ? 'menuitem' : 'menuitemradio'}
    aria-checked={props.checked}
    disabled={props.disabled}
    onClick={props.onPick}
  >
    <span>{props.children}</span>
    <Show when={props.checked}>
      <span aria-hidden="true">✓</span>
    </Show>
  </button>
)

/** The menu hangs under the row, over the file: its containing block is the file panel. */
const PhoneActions: Component<{ session: FileSession }> = (props) => {
  const s = props.session
  const actions = fileActions(s)
  const [open, setOpen] = createSignal(false)
  const pick = (act: () => void) => () => {
    setOpen(false)
    act()
  }
  return (
    <>
      <button
        class="flex w-11 shrink-0 cursor-pointer items-center justify-center border-l text-lg disabled:cursor-default disabled:opacity-40"
        style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text-muted)' }}
        onClick={() => setOpen(!open())}
        disabled={!actions.ready()}
        aria-label="File actions"
        aria-haspopup="menu"
        aria-expanded={open()}
        data-testid="file-actions-button"
      >
        ⋯
      </button>
      <Show when={open()}>
        <div class="absolute inset-0 z-40" onClick={() => setOpen(false)} />
        <div
          class="absolute top-10 right-1 z-50 w-44 overflow-hidden rounded-lg border shadow-lg"
          style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
          role="menu"
          data-testid="file-actions-menu"
        >
          <MenuItem onPick={pick(actions.download)}>Download</MenuItem>
          <MenuItem checked={s.mode() === 'view'} onPick={pick(() => s.setMode('view'))}>
            View
          </MenuItem>
          <MenuItem checked={s.mode() === 'edit'} onPick={pick(() => s.setMode('edit'))}>
            Edit
          </MenuItem>
          <Show when={s.mode() === 'edit'}>
            <MenuItem disabled={!actions.canSave()} onPick={pick(() => void s.save())}>
              {s.saving() ? 'Saving…' : 'Save'}
            </MenuItem>
          </Show>
        </div>
      </Show>
    </>
  )
}

export const FileToolbar: Component<{
  session: FileSession
  desktop: boolean
  /** The tabs, in order. */
  paths: string[]
  drawerOpen: boolean
  onToggleDrawer: () => void
  onSelect: (path: string) => void
  onClose: (path: string) => void
  onMove: (path: string, before: string | null) => void
  /** Desktop: the view picker's choice. */
  onSwitchView: (view: WorkspaceView) => void
}> = (props) => (
  <div
    class="flex h-10 shrink-0 items-stretch border-b"
    style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
    data-testid="file-header"
  >
    <button
      class="flex w-11 shrink-0 cursor-pointer items-center justify-center border-r"
      style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text-muted)' }}
      onClick={props.onToggleDrawer}
      title={props.drawerOpen ? 'Hide files' : 'Show files'}
      aria-label={props.drawerOpen ? 'Hide files' : 'Show files'}
      aria-expanded={props.drawerOpen}
      data-testid="file-drawer-toggle"
    >
      <FilesIcon class="h-4 w-4" />
    </button>

    <FileTabs
      paths={props.paths}
      shown={props.session.path()}
      dirty={props.session.dirty()}
      onSelect={props.onSelect}
      onClose={props.onClose}
      onMove={props.onMove}
    />

    <Show when={props.session.path()}>
      <Show when={props.desktop} fallback={<PhoneActions session={props.session} />}>
        <DesktopActions session={props.session} />
      </Show>
    </Show>

    {/* The picker's menu hangs under the row, in the file panel: this wrapper is not positioned. */}
    <Show when={props.desktop}>
      <div class="flex shrink-0 border-l" style={{ 'border-color': 'var(--c-border)' }}>
        <ViewPicker align="right" onSelect={props.onSwitchView} />
      </div>
    </Show>
  </div>
)
