// The workspace/chat split of both layouts: two panes and the handle between them. The decisions (where a drag
// rests, how a remembered size fits, what the buttons do) are in split.ts; this draws them.

import { batch, createEffect, createSignal, onCleanup, onMount, Show } from 'solid-js'
import type { Component } from 'solid-js'
import { DESKTOP_SNAP, PHONE_SNAP, fitChat, snapSplit, splitStep, type Split, type SplitState } from './split.js'
import {
  splitState,
  setSplitState,
  chatPanelWidth,
  setChatPanelWidth,
  chatPanelRatio,
  setChatPanelRatio
} from './store.js'

/** The length of the transition when a pane snaps open or shut. */
const SNAP_MS = 200
/** Pointer travel before a press on the handle counts as a drag rather than a click. */
const DRAG_SLOP_PX = 4
/** The desktop divider between two panes, the rail it widens to when a pane is closed, and the phone handle. */
const DIVIDER_PX = 4
const RAIL_PX = 20
const BAR_PX = 36

/** True while `on` is, and for `ms` after: a closing pane keeps its content until it has slid away. */
function createLingering(on: () => boolean, ms: number): () => boolean {
  const [lingering, setLingering] = createSignal(on())
  createEffect(() => {
    if (on()) {
      setLingering(true)
      return
    }
    const timer = setTimeout(() => setLingering(false), ms)
    onCleanup(() => clearTimeout(timer))
  })
  return () => on() || lingering()
}

/** A phone handle button: one step towards the chat (up) or the workspace (down). */
const StepButton: Component<{ label: string; arrow: '▲' | '▼'; onClick: (e: MouseEvent) => void }> = (props) => (
  <button
    class="flex h-full cursor-pointer items-center gap-1.5 border-none bg-transparent px-3 text-xs"
    style={{ color: 'var(--c-text-muted)' }}
    onClick={(e) => props.onClick(e)}
  >
    <span class="text-[9px]" aria-hidden="true">
      {props.arrow}
    </span>
    {props.label}
  </button>
)

/** 'x': the workspace left of the chat. 'y': the workspace above the chat. The axis is fixed per instance. */
export const ChatSplit: Component<{ axis: 'x' | 'y'; workspace: Component; chat: Component }> = (props) => {
  const horizontal = props.axis === 'x'
  const bounds = horizontal ? DESKTOP_SNAP : PHONE_SNAP
  const handlePx = horizontal ? DIVIDER_PX : BAR_PX
  let container!: HTMLDivElement
  let handle!: HTMLDivElement

  const [length, setLength] = createSignal(0)
  onMount(() => {
    const measure = () => setLength(horizontal ? container.clientWidth : container.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    onCleanup(() => observer.disconnect())
  })
  // Zero while hidden (another view is open) and before the first measurement.
  const measured = () => length() > 0
  /** The length the two panes share. */
  const room = () => Math.max(0, length() - handlePx)
  /** The remembered chat size as it fits now. */
  const fitted = () => fitChat(horizontal ? chatPanelWidth() : chatPanelRatio() * room(), room(), bounds)

  // While a drag is under way, where it would rest if released now.
  const [preview, setPreview] = createSignal<Split | null>(null)
  const state = (): SplitState => preview()?.state ?? splitState()
  /** A drag between the snap zones: the panes track the pointer, with no transition. */
  const following = () => preview()?.state === 'split'

  const chatBasis = () => {
    if (state() === 'ide') return '0px'
    if (state() === 'chat') return `calc(100% - ${horizontal ? RAIL_PX : BAR_PX}px)`
    if (measured()) return `${preview()?.chatPx ?? fitted()}px`
    return horizontal ? `${chatPanelWidth()}px` : `${chatPanelRatio() * 100}%`
  }

  /** `release` ends the drag under way; undefined when there is none. */
  let release: (() => void) | undefined
  /** Whether the last press on the handle became a drag. */
  let dragged = false
  onCleanup(() => release?.())

  const commit = (rest: Split) =>
    batch(() => {
      // A closed pane keeps the remembered size, for the next time the split opens.
      if (rest.state === 'split') {
        if (horizontal) setChatPanelWidth(rest.chatPx)
        else setChatPanelRatio(rest.chatPx / room())
      }
      setSplitState(rest.state)
      setPreview(null)
    })

  const onPointerDown = (down: PointerEvent) => {
    if (down.button !== 0 || release) return
    // No text selection, and an open on-screen keyboard stays open.
    down.preventDefault()
    dragged = false
    const along = (e: PointerEvent) => (horizontal ? e.clientX : e.clientY)

    const move = (e: PointerEvent) => {
      if (e.pointerId !== down.pointerId) return
      if (!dragged) {
        if (Math.abs(along(e) - along(down)) < DRAG_SLOP_PX) return
        dragged = true
        // The handle outlives the buttons in it, which come and go as the drag crosses the zones.
        handle.setPointerCapture(e.pointerId)
        document.body.style.userSelect = 'none'
        document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize'
      }
      const box = container.getBoundingClientRect()
      const chatPx = (horizontal ? box.right : box.bottom) - along(e) - handlePx / 2
      setPreview(snapSplit(chatPx, room(), bounds))
    }
    const end = (e: PointerEvent) => {
      if (e.pointerId !== down.pointerId) return
      const rest = preview()
      if (rest && e.type === 'pointerup') commit(rest)
      release?.()
    }

    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    release = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      setPreview(null)
      release = undefined
    }
  }

  /** A click on a handle button. */
  const press = (next: SplitState, e: MouseEvent) => {
    // The click that ends a drag does nothing. A keyboard activation (detail 0) never ends one.
    if (e.detail > 0 && dragged) return
    setSplitState(next)
  }

  const towardsChat = () => splitStep(state(), 'chat')
  const towardsWorkspace = () => splitStep(state(), 'ide')
  /** The desktop tab on the rail of a closed pane: it opens that pane again. */
  const edgeTab = () => {
    if (state() === 'ide') return towardsChat()
    if (state() === 'chat') return towardsWorkspace()
    return null
  }

  const workspaceMounted = createLingering(() => state() !== 'chat' || preview() !== null, SNAP_MS)

  const paneStyle = (hidden: boolean) => ({
    // Hidden once the slide has finished, so that nothing in a closed pane takes focus.
    visibility: hidden ? ('hidden' as const) : ('visible' as const),
    transition: following() ? 'none' : `flex-basis ${SNAP_MS}ms ease, visibility 0s linear ${hidden ? SNAP_MS : 0}ms`
  })
  /** A pane's content holds its split size while the pane slides, so it neither reflows nor loses its scroll. */
  const held = (px: number) => ({
    width: '100%',
    height: '100%',
    [horizontal ? 'min-width' : 'min-height']: `${measured() && !following() ? px : 0}px`
  })

  return (
    <div
      ref={container}
      class="flex h-full w-full overflow-hidden"
      classList={{ 'flex-col': !horizontal }}
      data-testid="chat-split"
      data-split={state()}
    >
      <div
        class="relative min-h-0 min-w-0 overflow-hidden"
        style={{ flex: '1 1 0', ...paneStyle(state() === 'chat') }}
        data-testid="split-workspace"
      >
        <div style={held(room() - fitted())}>
          <Show when={workspaceMounted()}>
            <props.workspace />
          </Show>
        </div>
      </div>

      <Show
        when={horizontal}
        fallback={
          <div
            ref={handle}
            class="grid shrink-0 cursor-row-resize touch-none grid-cols-[1fr_auto_1fr] items-stretch border-y select-none"
            style={{
              height: state() === 'ide' ? `calc(${BAR_PX}px + env(safe-area-inset-bottom))` : `${BAR_PX}px`,
              // At the bottom of the screen the handle clears the home indicator.
              'padding-bottom': state() === 'ide' ? 'env(safe-area-inset-bottom)' : '0px',
              'border-color': 'var(--c-border)',
              background: 'var(--c-bg-raised)'
            }}
            onPointerDown={onPointerDown}
            data-testid="split-handle"
          >
            <div class="justify-self-start">
              <Show when={towardsChat()}>
                {(step) => <StepButton arrow="▲" label={step().label} onClick={(e) => press(step().state, e)} />}
              </Show>
            </div>
            <span
              class="h-1 w-10 self-center rounded-full"
              style={{ background: preview() ? 'var(--c-accent)' : 'var(--c-text-muted)' }}
              aria-hidden="true"
            />
            <div class="justify-self-end">
              <Show when={towardsWorkspace()}>
                {(step) => <StepButton arrow="▼" label={step().label} onClick={(e) => press(step().state, e)} />}
              </Show>
            </div>
          </div>
        }
      >
        <div
          ref={handle}
          class="relative flex shrink-0 cursor-col-resize touch-none items-center justify-center select-none"
          classList={{
            'bg-[var(--c-accent)]': preview() !== null,
            'bg-[var(--c-border)] hover:bg-[color-mix(in_srgb,var(--c-accent)_40%,transparent)]': preview() === null
          }}
          style={{
            'flex-basis': `${edgeTab() ? RAIL_PX : DIVIDER_PX}px`,
            transition: following() ? 'none' : `flex-basis ${SNAP_MS}ms ease`
          }}
          onPointerDown={onPointerDown}
          data-testid="split-handle"
        >
          <Show
            when={edgeTab()}
            // A wider grab area than the divider draws.
            fallback={<div class="absolute inset-y-0 -right-1 -left-1 z-10" />}
          >
            {(tab) => (
              <button
                // Vertical text turns the logical padding utilities: px pads the top and bottom here.
                class="flex cursor-pointer items-center gap-1.5 rounded-md border px-3 py-0 text-xs [writing-mode:vertical-rl]"
                style={{
                  width: `${RAIL_PX}px`,
                  background: 'var(--c-bg-raised)',
                  'border-color': 'var(--c-border-strong)',
                  color: 'var(--c-text)'
                }}
                onClick={(e) => press(tab().state, e)}
              >
                {/* Points where the pane comes from, so it stays upright in the vertical text. */}
                <span class="text-[9px] [writing-mode:horizontal-tb]" aria-hidden="true">
                  {state() === 'ide' ? '◀' : '▶'}
                </span>
                {tab().label}
              </button>
            )}
          </Show>
        </div>
      </Show>

      <div
        class="min-h-0 min-w-0"
        classList={{ 'overflow-hidden': horizontal }}
        style={{ flex: `0 0 ${chatBasis()}`, ...paneStyle(state() === 'ide') }}
        data-testid="split-chat"
      >
        <div class="flex flex-col" style={held(fitted())}>
          <props.chat />
        </div>
      </div>
    </div>
  )
}
