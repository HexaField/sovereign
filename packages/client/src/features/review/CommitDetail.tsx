// What one graph row changed: its files, and the diff of the chosen file. A commit reads against `commit:<sha>` on
// the repo's checkout; an "Uncommitted changes" row reads `uncommitted` on its worktree. The diff is the one the
// old Diff panel drew (FileDiffBlock).

import { createEffect, createMemo, createSignal, For, Show, type Component } from 'solid-js'
import { FileDiffBlock } from '../diff/FileDiffBlock.js'
import { ViewModeToggle } from '../diff/ViewModeToggle.js'
import type { ScmStore } from '../scm/store.js'
import type { ScmAgainst } from '../scm/types.js'
import { useHeld } from '../scm/use-scm.js'
import { BackButton } from './BackButton.js'

const STATUS_LETTER = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  conflicted: '!',
  untracked: 'U'
} as const

export const CommitDetail: Component<{
  store: ScmStore
  checkout: string
  against: ScmAgainst
  title: string
  subtitle?: string
  /** Phone: a Back button */
  onBack?: () => void
}> = (props) => {
  const changes = useHeld(props.store, () => props.store.changes(props.checkout, props.against))
  const files = createMemo(() => changes()?.()?.changes ?? [])
  const [file, setFile] = createSignal<string | null>(null)
  // A new row, or a file that left the change, picks the first file again
  createEffect(() => {
    const list = files()
    if (!list.some((f) => f.path === file())) setFile(list[0]?.path ?? null)
  })
  const chosen = () => files().find((f) => f.path === file())

  return (
    <div class="flex h-full min-h-0 min-w-0 flex-col" data-testid="review-detail">
      <div class="flex shrink-0 items-center gap-2 border-b border-[var(--c-border)] px-3 py-2 text-xs">
        <Show when={props.onBack}>{(back) => <BackButton onBack={back()} />}</Show>
        <div class="min-w-0 flex-1">
          <div class="truncate font-semibold text-[var(--c-text)]">{props.title}</div>
          <Show when={props.subtitle}>
            <div class="truncate text-[var(--c-text-muted)]">{props.subtitle}</div>
          </Show>
        </div>
        <ViewModeToggle />
      </div>
      <Show
        when={files().length}
        fallback={
          <p class="p-4 text-xs text-[var(--c-text-muted)]">
            {changes()?.() ? 'No files changed.' : changes()?.error() ? 'Could not read the changes.' : 'Loading…'}
          </p>
        }
      >
        <div
          class="flex max-h-40 shrink-0 flex-col overflow-y-auto border-b border-[var(--c-border)] text-xs"
          data-testid="review-files"
        >
          <For each={files()}>
            {(f) => (
              <button
                type="button"
                class="flex cursor-pointer items-center gap-2 border-none px-3 py-1 text-left"
                style={{ background: file() === f.path ? 'var(--c-bg-raised)' : 'transparent' }}
                data-file={f.path}
                onClick={() => setFile(f.path)}
              >
                <span class="w-3 shrink-0 font-semibold text-[var(--c-text-muted)]">{STATUS_LETTER[f.status]}</span>
                <span class="min-w-0 flex-1 truncate text-[var(--c-text)]">{f.path}</span>
                <span class="shrink-0 text-[var(--c-success,#3fb950)]">+{f.additions}</span>
                <span class="shrink-0 text-[var(--c-danger,#f85149)]">−{f.deletions}</span>
              </button>
            )}
          </For>
        </div>
        <div class="min-h-0 flex-1 overflow-auto">
          <Show when={chosen()} keyed>
            {(change) => (
              <FileDiffBlock
                store={props.store}
                checkout={props.checkout}
                against={props.against}
                change={change}
                eager
              />
            )}
          </Show>
        </div>
      </Show>
    </div>
  )
}
