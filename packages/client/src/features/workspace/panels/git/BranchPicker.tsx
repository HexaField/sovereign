import type { Component } from 'solid-js'
import { Show, For, createSignal } from 'solid-js'

/** Branches matching the filter (case-insensitive substring). */
export function filterBranches(branches: string[], filter: string): string[] {
  const f = filter.toLowerCase()
  return f ? branches.filter((b) => b.toLowerCase().includes(f)) : branches
}

/** Offer "Create branch" when the filter names no existing branch. */
export function canCreateBranch(branches: string[], filter: string): boolean {
  const name = filter.trim()
  return !!name && !branches.includes(name)
}

const optionClass =
  'flex w-full cursor-pointer items-center gap-1.5 border-none bg-transparent px-2 py-1.5 text-left text-xs hover:bg-black/10'

/**
 * The branch button and its filter/create dropdown. `loadBranches` runs on each open; without `onCheckout` the
 * button only shows the branch (a checkout the old routes cannot reach).
 */
export const BranchPicker: Component<{
  branch: string | null
  busy: boolean
  loadBranches?: () => Promise<string[]>
  onCheckout?: (branch: string, create?: boolean) => void
}> = (props) => {
  const [open, setOpen] = createSignal(false)
  const [filter, setFilter] = createSignal('')
  const [branches, setBranches] = createSignal<string[]>([])
  const shown = () => filterBranches(branches(), filter())
  const showCreate = () => canCreateBranch(branches(), filter())
  const label = () => props.branch ?? '(detached)'

  const close = () => {
    setOpen(false)
    setFilter('')
  }
  const pick = (branch: string, create?: boolean) => {
    close()
    props.onCheckout?.(branch, create)
  }
  const toggle = () => {
    if (!props.onCheckout) return
    if (!open() && props.loadBranches) void props.loadBranches().then(setBranches)
    setOpen(!open())
    setFilter('')
  }

  return (
    <div class="relative">
      <button
        class="flex w-full items-center gap-1.5 rounded border border-[var(--c-border)] bg-[var(--c-bg)] px-2 py-1.5"
        classList={{ 'cursor-pointer': !props.busy && !!props.onCheckout, 'opacity-60': props.busy }}
        disabled={props.busy}
        onClick={toggle}
      >
        <span class="text-xs text-[var(--c-text-muted)]">⎇</span>
        <span class="flex-1 text-left text-xs font-medium text-[var(--c-text-heading)]">
          {props.busy ? 'Switching…' : label()}
        </span>
        <Show when={props.onCheckout}>
          <span class="text-[10px] text-[var(--c-text-muted)]">{open() ? '▼' : '▶'}</span>
        </Show>
      </button>

      <Show when={open()}>
        <div class="absolute right-0 left-0 z-50 mt-1 flex max-h-[240px] flex-col overflow-hidden rounded border border-[var(--c-border)] bg-[var(--c-bg-raised,var(--c-bg))] shadow-[0_4px_12px_rgba(0,0,0,0.3)]">
          <input
            class="w-full border-b border-[var(--c-border)] bg-transparent px-2 py-1.5 text-xs text-[var(--c-text)] outline-none"
            placeholder="Filter or create branch…"
            value={filter()}
            onInput={(e) => setFilter(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') close()
              else if (e.key === 'Enter') {
                if (showCreate()) pick(filter().trim(), true)
                else if (shown().length === 1) pick(shown()[0])
              }
            }}
            ref={(el) => setTimeout(() => el.focus(), 0)}
          />
          <div class="flex-1 overflow-auto">
            <Show when={showCreate()}>
              <button class={`${optionClass} text-[var(--c-accent)]`} onClick={() => pick(filter().trim(), true)}>
                + Create branch: <strong>{filter().trim()}</strong>
              </button>
            </Show>
            <For each={shown()}>
              {(b) => (
                <button
                  class={optionClass}
                  classList={{
                    'text-[var(--c-accent)] font-semibold': b === props.branch,
                    'text-[var(--c-text)] font-normal': b !== props.branch
                  }}
                  onClick={() => (b === props.branch ? close() : pick(b))}
                >
                  <Show when={b === props.branch}>
                    <span class="text-[var(--c-accent)]">✓</span>
                  </Show>
                  {b}
                </button>
              )}
            </For>
            <Show when={shown().length === 0 && !showCreate()}>
              <p class="px-2 py-1.5 text-xs text-[var(--c-text-muted)]">No branches found</p>
            </Show>
          </div>
        </div>
      </Show>
    </div>
  )
}
