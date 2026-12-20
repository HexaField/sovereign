// The open files, side by side in a strip that scrolls sideways; the one on screen stays in view.
// A tab can be dragged to a new place (a mouse or pen at once, a finger after a short hold, so a swipe still
// scrolls the strip), or moved with Alt+Shift+Left / Right.
import { For, Show, createEffect, createSignal, onCleanup, onMount, type Component } from 'solid-js'
import { fileName } from './file-kind.js'
import { DRAG_THRESHOLD, TOUCH_HOLD_MS, dropBefore, keyMove, movesTab, type TabBox } from './tab-drag.js'

/** Where a dragged tab would land: a line of no width, so the tabs do not shift while it moves. */
const DropMark: Component = () => (
  <span class="relative w-0 shrink-0 self-stretch" data-testid="file-tab-drop">
    <span class="absolute inset-y-0 -left-px w-0.5" style={{ background: 'var(--c-accent)' }} />
  </span>
)

export const FileTabs: Component<{
  paths: string[]
  /** The file on screen. */
  shown: string | null
  /** Whether the file on screen has unsaved edits. */
  dirty: boolean
  /** Switch to a file (the panel asks before dropping unsaved edits). */
  onSelect: (path: string) => void
  onClose: (path: string) => void
  /** A tab was dragged (or keyed) to a new place: `path` goes just before `before`, or to the end when null. */
  onMove: (path: string, before: string | null) => void
}> = (props) => {
  let strip!: HTMLDivElement
  let row!: HTMLDivElement
  /** The tab being dragged and the tab it would land before (null: at the end). */
  const [drag, setDrag] = createSignal<{ path: string; before: string | null } | null>(null)
  /** A drag ends with a click on the tab; that click must not select it. */
  let dragEnded = false

  const boxes = (): TabBox[] =>
    [...strip.querySelectorAll<HTMLElement>('[data-file-tab]')].map((el) => {
      const r = el.getBoundingClientRect()
      return { path: el.dataset.fileTab!, left: r.left, right: r.right }
    })

  const press = (e: PointerEvent, path: string) => {
    if (e.button !== 0 || e.isPrimary === false) return
    const touch = e.pointerType === 'touch'
    const tab = e.currentTarget as HTMLElement
    const { pointerId, clientX: startX, clientY: startY } = e
    let ready = !touch
    let dragging = false
    let hold: ReturnType<typeof setTimeout> | undefined

    const blockScroll = (te: TouchEvent) => {
      if (ready && te.cancelable) te.preventDefault()
    }
    const stop = () => {
      clearTimeout(hold)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('touchmove', blockScroll)
      setDrag(null)
    }
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (!dragging) {
        const far = Math.hypot(ev.clientX - startX, ev.clientY - startY) >= DRAG_THRESHOLD
        // A finger that moves before the hold is a swipe: the strip scrolls, no drag.
        if (touch && !ready) return far ? stop() : undefined
        if (!far) return
        dragging = true
        tab.setPointerCapture?.(pointerId)
      }
      const s = strip.getBoundingClientRect()
      if (ev.clientX < s.left + 24) strip.scrollLeft -= 12
      else if (ev.clientX > s.right - 24) strip.scrollLeft += 12
      setDrag({ path, before: dropBefore(boxes(), path, ev.clientX) })
    }
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      const target = drag()
      if (dragging && target) {
        dragEnded = true
        setTimeout(() => (dragEnded = false), 0)
        if (movesTab(props.paths, path, target.before)) props.onMove(path, target.before)
      }
      stop()
    }
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) stop()
    }

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    if (touch) {
      window.addEventListener('touchmove', blockScroll, { passive: false })
      hold = setTimeout(() => (ready = true), TOUCH_HOLD_MS)
    }
  }

  /** Move a tab one place with the keyboard, and keep the focus on it. */
  const keyed = (e: KeyboardEvent, path: string) => {
    const move = keyMove(props.paths, path, e)
    if (!move) return
    e.preventDefault()
    props.onMove(path, move.before)
    const button = e.currentTarget as HTMLElement
    queueMicrotask(() => button.focus())
  }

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
              <>
                <Show when={drag() && drag()!.before === path}>
                  <DropMark />
                </Show>
                <div
                  class="group flex shrink-0 items-center select-none"
                  onPointerDown={(e) => press(e, path)}
                  onContextMenu={(e) => {
                    if (drag()) e.preventDefault()
                  }}
                  style={{
                    opacity: drag()?.path === path ? '0.5' : '1',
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
                    onClick={() => {
                      if (!dragEnded) props.onSelect(path)
                    }}
                    onAuxClick={(e) => {
                      // Middle click closes, as in a browser.
                      if (e.button === 1) {
                        e.preventDefault()
                        props.onClose(path)
                      }
                    }}
                    onKeyDown={(e) => keyed(e, path)}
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
              </>
            )
          }}
        </For>
        <Show when={drag() && drag()!.before === null}>
          <DropMark />
        </Show>
      </div>
    </div>
  )
}
