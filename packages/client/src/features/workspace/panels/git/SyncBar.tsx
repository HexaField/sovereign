import type { Component } from 'solid-js'
import { Show } from 'solid-js'

const barButton =
  'flex flex-1 items-center justify-center gap-1 rounded border border-[var(--c-border)] bg-[var(--c-bg)] px-2 py-1 text-[10px] font-medium text-[var(--c-text)] enabled:cursor-pointer disabled:cursor-default disabled:opacity-60'

/** Pull / Push, or one Sync (pull then push) when the branch is both ahead and behind. */
export const SyncBar: Component<{
  ahead: number
  behind: number
  pushing: boolean
  pulling: boolean
  onPull: () => void
  onPush: () => void
  onSync: () => void
}> = (props) => {
  const diverged = () => props.ahead > 0 && props.behind > 0
  return (
    <div class="flex items-center gap-1">
      <Show
        when={diverged()}
        fallback={
          <>
            <button class={barButton} disabled={props.pulling} onClick={() => props.onPull()} title="Pull">
              {props.pulling ? '↓…' : '↓'} Pull
              <Show when={props.behind > 0}>
                <span class="ml-0.5 rounded-full bg-[var(--c-warning,#f59e0b)] px-1 text-[9px] text-white">
                  {props.behind}
                </span>
              </Show>
            </button>
            <button class={barButton} disabled={props.pushing} onClick={() => props.onPush()} title="Push">
              {props.pushing ? '↑…' : '↑'} Push
              <Show when={props.ahead > 0}>
                <span class="ml-0.5 rounded-full bg-[var(--c-accent)] px-1 text-[9px] text-white">{props.ahead}</span>
              </Show>
            </button>
          </>
        }
      >
        <button
          class={barButton}
          disabled={props.pushing || props.pulling}
          onClick={() => props.onSync()}
          title="Pull then Push"
        >
          {props.pulling ? '↓…' : props.pushing ? '↑…' : '↑↓'} Sync
          <span class="text-[var(--c-warning,#f59e0b)]">↓{props.behind}</span>
          <span class="text-[var(--c-accent)]">↑{props.ahead}</span>
        </button>
      </Show>
    </div>
  )
}
