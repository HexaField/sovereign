import { Show, For } from 'solid-js'
import type { ScmCheckout } from '../scm/types.js'
import { baseBranchName, dirtyCount } from '../scm/model.js'

export function prStateClass(state: string): string {
  switch (state) {
    case 'open':
      return 'text-[#22c55e]'
    case 'merged':
      return 'text-[#a78bfa]'
    case 'draft':
      return 'text-[#6b7280]'
    case 'closed':
      return 'text-[#ef4444]'
    default:
      return 'text-[var(--c-text-muted)]'
  }
}

/** The active checkout: label, branch, its base, commits ahead and the PR. */
export function RepoHeader(props: { checkout: ScmCheckout; label: string }) {
  const c = () => props.checkout
  const base = () => baseBranchName(c().baseRef)
  return (
    <div class="flex shrink-0 flex-col gap-1 border-b border-[var(--c-border)] px-3 py-2">
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="text-[13px] font-semibold text-[var(--c-text-heading)]">{props.label}</span>
        <span class="rounded-lg bg-[rgba(99,102,241,0.15)] px-1.5 py-px font-mono text-[11px] text-[#818cf8]">
          {c().branch ?? '(detached)'}
        </span>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <Show when={base() && c().branch !== base()}>
          <span class="text-[10px] text-[var(--c-text-muted)]">← {base()}</span>
        </Show>
        <Show when={c().ahead > 0}>
          <span class="text-[10px] text-[var(--c-text-muted)]">
            {c().ahead} commit{c().ahead !== 1 ? 's' : ''} ahead
          </span>
        </Show>
        <Show when={c().pr}>
          {(pr) => (
            <a
              href={pr().url}
              target="_blank"
              rel="noopener noreferrer"
              class={`inline-flex items-center gap-[3px] rounded-lg bg-[rgba(99,102,241,0.1)] px-1.5 py-px text-[10px] no-underline ${prStateClass(pr().state)}`}
            >
              <span class="text-[8px]">●</span>#{pr().number} {pr().state}
            </a>
          )}
        </Show>
        <Show when={c().missing}>
          <span class="text-[10px] text-[var(--c-error,#ef4444)]">Repo not found on disk</span>
        </Show>
      </div>
    </div>
  )
}

/** One chip per checkout with its uncommitted-file count, and the pin toggle. */
export function RepoPicker(props: {
  checkouts: ScmCheckout[]
  labels: Map<string, string>
  activeId: string | null
  pinned: string | null | undefined
  onSelect: (c: ScmCheckout) => void
  onPin: (c: ScmCheckout) => void
}) {
  return (
    <div class="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--c-border)] px-2 py-1">
      <For each={props.checkouts}>
        {(c) => {
          const active = () => props.activeId === c.id
          const pinned = () => !!props.pinned && props.pinned.replace(/\/+$/, '') === c.path.replace(/\/+$/, '')
          const count = () => dirtyCount(c)
          return (
            <div class="inline-flex shrink-0 items-center">
              <button
                onClick={() => props.onSelect(c)}
                title={c.path}
                class="inline-flex cursor-pointer items-center gap-1 rounded-l-md border border-r-0 px-2 py-0.5 text-[11px]"
                classList={{
                  'border-[var(--c-accent)] bg-[rgba(99,102,241,0.1)] text-[var(--c-accent)]': active(),
                  'border-[var(--c-border)] bg-transparent text-[var(--c-text)]': !active()
                }}
              >
                <span classList={{ 'font-semibold': active() }}>{props.labels.get(c.id) ?? c.name}</span>
                <Show when={count() > 0}>
                  <span
                    class="inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-[7px] px-[3px] text-[9px] font-bold text-white"
                    classList={{ 'bg-[var(--c-accent)]': active(), 'bg-[var(--c-text-muted)]': !active() }}
                  >
                    {count()}
                  </span>
                </Show>
              </button>
              <button
                onClick={() => props.onPin(c)}
                title={pinned() ? 'Unpin repo from thread' : 'Pin repo to thread'}
                class="inline-flex h-[22px] w-[22px] cursor-pointer items-center justify-center rounded-r-md border p-0 text-[11px]"
                classList={{
                  'border-[var(--c-accent)]': active(),
                  'border-[var(--c-border)]': !active(),
                  'bg-[rgba(99,102,241,0.15)] text-[var(--c-accent)]': pinned(),
                  'bg-transparent text-[var(--c-text-muted)]': !pinned()
                }}
              >
                {pinned() ? '📌' : '📍'}
              </button>
            </div>
          )
        }}
      </For>
    </div>
  )
}
