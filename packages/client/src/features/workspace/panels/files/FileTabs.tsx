// The open files, side by side in a strip that scrolls sideways; the one on screen stays in view.
import { For, Show, createEffect, onCleanup, onMount, type Component } from 'solid-js'
import { fileName } from './file-kind.js'

export const FileTabs: Component<{
  paths: string[]
  /** The file on screen. */
  shown: string | null
  /** Whether the file on screen has unsaved edits. */
  dirty: boolean
  /** Switch to a file (the panel asks before dropping unsaved edits). */
  onSelect: (path: string) => void
  onClose: (path: string) => void
}> = (props) => {
  let strip!: HTMLDivElement
  let row!: HTMLDivElement

  /** Scroll the strip so the tab of the file on screen shows whole. */
  const reveal = () => {
    if (!props.shown) return
    const tab = strip.querySelector<HTMLElement>(`[data-file-tab="${CSS.escape(props.shown)}"]`)
    if (!tab) return
    const t = tab.getBoundingClientRect()
    const s = strip.getBoundingClientRect()
    if (t.left < s.left) strip.scrollLeft -= s.left - t.left
    else if (t.right > s.right) strip.scrollLeft += Math.min(t.right - s.right, t.left - s.left)
  }

  createEffect(() => {
    if (props.shown) requestAnimationFrame(reveal)
  })

  // The tab also moves when the strip or the row of tabs changes size after that: a tab added or marked
  // unsaved, the pane resized, the actions beside the strip appearing.
  onMount(() => {
    const sizes = new ResizeObserver(reveal)
    sizes.observe(strip)
    sizes.observe(row)
    onCleanup(() => sizes.disconnect())
  })

  return (
    <div
      ref={strip}
      class="scrollbar-none flex min-w-0 flex-1 overflow-x-auto overscroll-x-contain"
      data-testid="file-tabs"
      role="tablist"
      aria-label="Open files"
      onWheel={(e) => {
        // A mouse wheel only turns up and down.
        if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY
      }}
    >
      <div ref={row} class="flex shrink-0">
        <For
          each={props.paths}
          fallback={
            <span class="self-center px-3 text-xs" style={{ color: 'var(--c-text-muted)' }}>
              No open files
            </span>
          }
        >
          {(path) => {
            const active = () => props.shown === path
            return (
              <div
                class="group flex shrink-0 items-center"
                style={{
                  background: active() ? 'var(--c-bg)' : 'transparent',
                  'border-right': '1px solid var(--c-border)',
                  'box-shadow': active() ? 'inset 0 -2px 0 var(--c-accent)' : 'none'
                }}
                data-file-tab={path}
                data-active={active() ? 'true' : 'false'}
              >
                <button
                  class="flex h-full cursor-pointer items-center gap-1.5 pr-1 pl-3 text-xs whitespace-nowrap"
                  style={{
                    color: active() ? 'var(--c-text)' : 'var(--c-text-muted)',
                    'padding-right': active() ? undefined : '0.75rem',
                    'font-weight': active() ? '500' : '400'
                  }}
                  role="tab"
                  aria-selected={active()}
                  onClick={() => props.onSelect(path)}
                  title={path}
                >
                  {fileName(path)}
                  <Show when={active() && props.dirty}>
                    <span class="text-[10px]" style={{ color: '#f59e0b' }} title="Unsaved changes">
                      ●
                    </span>
                  </Show>
                </button>
                {/* Inactive tabs show their close button on hover only: on touch, a tab scrolled half out of the
                    strip shows part of its name, never a lone close button. */}
                <button
                  class="h-full w-7 cursor-pointer items-center justify-center text-[10px] opacity-60 hover:opacity-100"
                  classList={{ flex: active(), 'hidden group-hover:flex': !active() }}
                  style={{ color: 'var(--c-text-muted)' }}
                  onClick={() => props.onClose(path)}
                  aria-label={`Close ${fileName(path)}`}
                  title="Close"
                >
                  ✕
                </button>
              </div>
            )
          }}
        </For>
      </div>
    </div>
  )
}
