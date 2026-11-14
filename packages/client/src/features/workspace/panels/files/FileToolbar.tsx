// The bar above the open file: tree toggle (desktop) or back (phone), name, download, View/Edit, Save, size.
import { Show, type Component } from 'solid-js'
import { fileName, formatBytes } from './file-kind.js'
import type { FileData } from './api.js'
import type { FileSession } from './session.js'

function download(path: string, fd: FileData): void {
  const mime = fd.encoding === 'base64' ? 'application/octet-stream' : 'text/plain'
  const content = fd.encoding === 'base64' ? Uint8Array.from(atob(fd.content), (c) => c.charCodeAt(0)) : fd.content
  const url = URL.createObjectURL(new Blob([content], { type: mime }))
  const a = document.createElement('a')
  a.href = url
  a.download = fileName(path)
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

const modeButton = (active: boolean) => ({
  background: active ? 'var(--c-accent)' : 'transparent',
  color: active ? '#fff' : 'var(--c-text-muted)'
})

export const FileToolbar: Component<{
  session: FileSession
  desktop: boolean
  drawerOpen: boolean
  onToggleDrawer: () => void
  /** Phone: back to the tree. */
  onBack: () => void
  showBack: boolean
}> = (props) => {
  const s = props.session
  const hasFile = () => !!s.data() && !!s.path()
  return (
    <div
      class="flex shrink-0 items-center gap-2 border-b px-3 py-1.5"
      style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
    >
      <Show when={props.desktop}>
        <button
          class="rounded px-1.5 py-0.5 text-[11px] transition-colors"
          style={{ color: 'var(--c-text-muted)', background: 'transparent' }}
          onClick={props.onToggleDrawer}
          title={props.drawerOpen ? 'Hide files' : 'Show files'}
        >
          {props.drawerOpen ? '◀' : '▶'}
        </button>
      </Show>

      <Show when={props.showBack}>
        <button
          class="rounded px-1.5 py-0.5 text-[11px] transition-colors"
          style={{ color: 'var(--c-text-muted)', background: 'transparent' }}
          onClick={props.onBack}
          title="Back to files"
        >
          ← Files
        </button>
      </Show>

      <Show when={hasFile()}>
        <div class="flex min-w-0 items-center gap-1.5">
          <span class="truncate text-[12px] font-medium" style={{ color: 'var(--c-text)' }}>
            {fileName(s.path()!)}
          </span>
          <Show when={s.dirty()}>
            <span class="text-[10px]" style={{ color: '#f59e0b' }} title="Unsaved changes">
              ●
            </span>
          </Show>
        </div>

        <div class="ml-auto flex items-center gap-1.5">
          <button
            class="cursor-pointer rounded px-2 py-1 text-[10px] transition-colors hover:brightness-125"
            style={{ color: 'var(--c-text-muted)', border: '1px solid var(--c-border)', background: 'transparent' }}
            onClick={() => {
              const fp = s.path()
              const fd = s.data()
              if (fp && fd) download(fp, fd)
            }}
            title="Download file"
          >
            ⬇
          </button>

          <div class="flex overflow-hidden rounded" style={{ border: '1px solid var(--c-border)' }}>
            <button
              class="cursor-pointer px-2.5 py-1 text-[10px] transition-colors"
              style={modeButton(s.mode() === 'view')}
              onClick={() => s.setMode('view')}
            >
              View
            </button>
            <button
              class="cursor-pointer px-2.5 py-1 text-[10px] transition-colors"
              style={modeButton(s.mode() === 'edit')}
              onClick={() => s.setMode('edit')}
            >
              Edit
            </button>
          </div>

          <Show when={s.mode() === 'edit'}>
            <button
              class="cursor-pointer rounded px-2.5 py-1 text-[10px] transition-colors"
              style={{
                background: s.dirty() ? 'var(--c-accent)' : 'var(--c-bg-secondary, var(--c-bg-raised))',
                color: s.dirty() ? '#fff' : 'var(--c-text-muted)'
              }}
              onClick={() => void s.save()}
              disabled={!s.dirty() || s.saving()}
            >
              {s.saving() ? 'Saving…' : '⌘S Save'}
            </button>
          </Show>

          <Show when={s.data() && props.desktop}>
            <span class="text-[9px]" style={{ color: 'var(--c-text-muted)' }}>
              {formatBytes(s.data()!.size)}
            </span>
          </Show>
        </div>
      </Show>
    </div>
  )
}
