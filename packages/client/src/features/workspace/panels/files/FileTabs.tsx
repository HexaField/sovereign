// The open-file tabs above the viewer.
import { For, Show, type Component } from 'solid-js'
import { activeFileTabId, openFileTabs, type OpenFileTab } from '../../store.js'

export const FileTabBar: Component<{
  /** Switch to a tab's file (the panel asks before dropping unsaved edits). */
  onSelectTab: (tab: OpenFileTab) => void
  onCloseTab: (tab: OpenFileTab) => void
}> = (props) => (
  <Show when={openFileTabs().length > 0}>
    <div
      class="scrollbar-none flex shrink-0 items-center gap-0 overflow-x-auto border-b"
      style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
    >
      <For each={openFileTabs()}>
        {(tab) => {
          const active = () => activeFileTabId() === tab.id
          return (
            <div
              class="group flex shrink-0 items-center"
              style={{
                background: active() ? 'var(--c-bg)' : 'transparent',
                'border-right': '1px solid var(--c-border)'
              }}
            >
              <button
                class="px-3 py-1.5 text-[11px] transition-colors"
                style={{
                  color: active() ? 'var(--c-text)' : 'var(--c-text-muted)',
                  'font-weight': active() ? '500' : '400'
                }}
                onClick={() => props.onSelectTab(tab)}
                title={tab.path}
              >
                {tab.label}
              </button>
              <button
                class="px-1 py-1 text-[10px] opacity-0 transition-opacity group-hover:opacity-100"
                style={{ color: 'var(--c-text-muted)' }}
                onClick={(e) => {
                  e.stopPropagation()
                  props.onCloseTab(tab)
                }}
                title="Close tab"
              >
                ✕
              </button>
            </div>
          )
        }}
      </For>
    </div>
  </Show>
)
