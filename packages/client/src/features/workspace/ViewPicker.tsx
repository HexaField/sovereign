// The view picker (Files, Review): a button naming the view, and its menu. It ends the file view's header row on a
// desktop, and sits in the file drawer's header or the Review row on a phone. The menu hangs under a
// header row of the nearest positioned ancestor and scrolls within it, so a short pane does not cut it off.
import { For, Show, createSignal, type Component } from 'solid-js'
import { WORKSPACE_VIEWS, workspaceView, type WorkspaceView } from './store.js'

export const ViewPicker: Component<{
  /** The side of the pane the menu lines up with. */
  align: 'left' | 'right'
  onSelect: (view: WorkspaceView) => void
}> = (props) => {
  const [open, setOpen] = createSignal(false)
  const label = () => WORKSPACE_VIEWS.find((t) => t.key === workspaceView())?.label ?? 'Files'
  return (
    <>
      <button
        class="flex h-full shrink-0 cursor-pointer items-center px-3 text-sm font-medium"
        style={{ color: 'var(--c-text-heading)' }}
        onClick={() => setOpen(!open())}
        aria-haspopup="menu"
        aria-expanded={open()}
        data-testid="view-picker"
      >
        {label()} ▾
      </button>
      <Show when={open()}>
        <div class="absolute inset-0 z-40" onClick={() => setOpen(false)} />
        <div
          class="absolute top-10 z-50 max-h-[calc(100%-2.5rem)] w-48 overflow-y-auto border shadow-lg"
          classList={{ 'left-0': props.align === 'left', 'right-0': props.align === 'right' }}
          style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
          role="menu"
        >
          <For each={WORKSPACE_VIEWS}>
            {(tab) => (
              <button
                class="block w-full cursor-pointer px-3 py-2 text-left text-sm transition-colors"
                style={{
                  background: workspaceView() === tab.key ? 'var(--c-accent)' : 'transparent',
                  color: 'var(--c-text)'
                }}
                role="menuitem"
                onClick={() => {
                  setOpen(false)
                  props.onSelect(tab.key)
                }}
              >
                {tab.label}
              </button>
            )}
          </For>
        </div>
      </Show>
    </>
  )
}
