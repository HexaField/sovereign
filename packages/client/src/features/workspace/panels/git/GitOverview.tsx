import type { Component } from 'solid-js'
import { Show, For } from 'solid-js'
import type { ScmCheckout } from '../../../scm/types.js'
import { changeSummary, groupCheckouts } from '../../../scm/model.js'

export const GONE_MESSAGE = 'Repo not found on disk'

/** One checkout's card: name, branch with ↑↓, and its change summary (or that it is gone from disk). */
export const CheckoutCard: Component<{ checkout: ScmCheckout; onOpen: (c: ScmCheckout) => void; nested?: boolean }> = (
  props
) => {
  const c = () => props.checkout
  const summary = () => (c().missing ? null : changeSummary(c()))
  return (
    <button
      class="flex w-full cursor-pointer flex-col gap-1 rounded border bg-[var(--c-bg)] px-3 py-2 text-left transition-colors hover:brightness-110"
      classList={{
        'border-[var(--c-warning,#f59e0b)]': summary()?.clean === false,
        'border-[var(--c-border)]': summary()?.clean !== false,
        'ml-3 w-[calc(100%-0.75rem)]': !!props.nested
      }}
      data-checkout={c().id}
      onClick={() => props.onOpen(c())}
    >
      <span class="text-xs font-semibold text-[var(--c-text-heading)]">
        <Show when={props.nested}>
          <span class="mr-1 text-[10px] font-normal text-[var(--c-text-muted)]">worktree</span>
        </Show>
        {c().name}
      </span>
      <Show when={!c().missing}>
        <div class="flex items-center gap-1.5">
          <span class="text-[10px] text-[var(--c-text-muted)]">⎇</span>
          <span class="text-[10px] font-medium text-[var(--c-text)]">{c().branch ?? '(detached)'}</span>
          <Show when={c().ahead > 0}>
            <span class="text-[10px] text-[var(--c-accent)]">↑{c().ahead}</span>
          </Show>
          <Show when={c().behind > 0}>
            <span class="text-[10px] text-[var(--c-warning,#f59e0b)]">↓{c().behind}</span>
          </Show>
        </div>
      </Show>
      <Show when={summary()} fallback={<span class="text-[10px] text-[var(--c-error,#ef4444)]">{GONE_MESSAGE}</span>}>
        {(sum) => (
          <span
            class="text-[10px]"
            classList={{
              'text-[var(--c-success,#22c55e)]': sum().clean,
              'text-[var(--c-warning,#f59e0b)]': !sum().clean
            }}
          >
            {sum().text}
          </span>
        )}
      </Show>
    </button>
  )
}

const detectClass = 'disabled:cursor-default disabled:opacity-60 enabled:cursor-pointer'

/** The org's checkouts, worktrees under their repo, and "Detect repos". */
export const GitOverview: Component<{
  checkouts: ScmCheckout[] | undefined
  loading: boolean
  error: string | null
  detecting: boolean
  onDetect: () => void
  onOpen: (c: ScmCheckout) => void
}> = (props) => {
  const groups = () => groupCheckouts(props.checkouts ?? [])
  return (
    <div class="flex flex-col gap-2 p-2">
      <Show when={props.error}>
        <div class="rounded bg-[rgba(239,68,68,0.1)] px-2 py-1 text-xs text-[var(--c-error,#ef4444)]">
          {props.error}
        </div>
      </Show>
      <Show
        when={props.checkouts || !props.loading}
        fallback={<p class="p-2 text-xs text-[var(--c-text-muted)]">Loading projects…</p>}
      >
        <Show
          when={groups().length > 0}
          fallback={
            <div class="flex flex-col items-center gap-2 py-6">
              <p class="text-xs text-[var(--c-text-muted)]">No repositories found</p>
              <button
                class={`rounded bg-[var(--c-accent)] px-3 py-1.5 text-xs font-medium text-white ${detectClass}`}
                disabled={props.detecting}
                onClick={() => props.onDetect()}
              >
                {props.detecting ? 'Detecting…' : 'Detect repos'}
              </button>
            </div>
          }
        >
          <For each={groups()}>
            {(g) => (
              <>
                <Show when={g.main}>{(m) => <CheckoutCard checkout={m()} onOpen={props.onOpen} />}</Show>
                <For each={g.worktrees}>
                  {(w) => <CheckoutCard checkout={w} onOpen={props.onOpen} nested={!!g.main} />}
                </For>
              </>
            )}
          </For>
          <button
            class={`mt-1 flex w-full items-center justify-center gap-1 rounded border border-dashed border-[var(--c-border)] bg-transparent px-2 py-1.5 text-[10px] text-[var(--c-text-muted)] transition-colors ${detectClass}`}
            disabled={props.detecting}
            onClick={() => props.onDetect()}
          >
            {props.detecting ? 'Detecting…' : '+ Detect repos'}
          </button>
        </Show>
      </Show>
    </div>
  )
}
