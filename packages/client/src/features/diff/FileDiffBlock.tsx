import { createMemo, createSignal, onCleanup, Show } from 'solid-js'
import type { ScmStore } from '../scm/store.js'
import type { ScmAgainst, ScmChange } from '../scm/types.js'
import { toDiffHunks } from '../scm/model.js'
import { useHeld } from '../scm/use-scm.js'
import { diffViewMode, type DiffViewMode } from './store.js'
import { SplitHunks, UnifiedHunks } from './DiffLines.js'

const hasObserver = () => typeof IntersectionObserver !== 'undefined'

/**
 * One file's diff in the content panel: a sticky header that collapses it, then its hunks. The diff is read from the
 * store only once the block nears the viewport (the all-files view of a big change asks per file, under the store's
 * request cap), and held while shown so a push re-reads it.
 */
export function FileDiffBlock(props: {
  store: ScmStore
  checkout: string
  against: ScmAgainst
  change: ScmChange
  /** Load at once (a single selected file). */
  eager?: boolean
  mode?: DiffViewMode
}) {
  const [collapsed, setCollapsed] = createSignal(false)
  const [seen, setSeen] = createSignal(!!props.eager || !hasObserver())
  let observer: IntersectionObserver | undefined
  const watchEl = (el: HTMLDivElement) => {
    if (seen()) return
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true)
          observer?.disconnect()
        }
      },
      { rootMargin: '400px 0px' }
    )
    observer.observe(el)
  }
  onCleanup(() => observer?.disconnect())

  const diff = useHeld(props.store, () =>
    seen() && !props.change.binary ? props.store.fileDiff(props.checkout, props.against, props.change.path) : null
  )
  const hunks = createMemo(() => toDiffHunks(diff()?.()?.hunks ?? []))
  const binary = () => !!props.change.binary || !!diff()?.()?.binary
  const mode = () => props.mode ?? diffViewMode()
  const renamedFrom = () => props.change.oldPath ?? diff()?.()?.oldPath

  return (
    <div class="mb-0.5" ref={watchEl} data-path={props.change.path}>
      <div
        onClick={() => setCollapsed(!collapsed())}
        class="sticky top-0 z-10 flex cursor-pointer items-center gap-2 border-y border-[var(--c-border)] bg-[var(--c-bg-raised)] px-4 py-2 select-none"
      >
        <span
          class="w-3 shrink-0 text-[10px] text-[var(--c-text-muted)] transition-transform duration-150 ease-in-out"
          classList={{ '-rotate-90': collapsed() }}
        >
          ▾
        </span>
        <Show when={binary()}>
          <span class="rounded bg-[rgba(107,114,128,0.2)] px-1.5 py-px text-[10px] text-[var(--c-text-muted)]">
            BINARY
          </span>
        </Show>
        <Show when={renamedFrom()} fallback={<span class="text-xs text-[var(--c-text)]">{props.change.path}</span>}>
          <span class="text-xs text-[#a78bfa]">
            {renamedFrom()} → {props.change.path}
          </span>
        </Show>
      </div>
      <Show when={!collapsed() && !binary()}>
        <Show
          when={diff()?.()}
          fallback={
            <div class="px-4 py-2 text-[11px] text-[var(--c-text-muted)]">
              {diff()?.error() ? 'Failed to load diff' : 'Loading…'}
            </div>
          }
        >
          <Show
            when={hunks().length > 0}
            fallback={
              <div class="px-4 py-4 text-center text-[11px] text-[var(--c-text-muted)]">
                No diff content (file may have only whitespace changes)
              </div>
            }
          >
            <Show when={mode() === 'unified'} fallback={<SplitHunks hunks={hunks()} filePath={props.change.path} />}>
              <UnifiedHunks hunks={hunks()} filePath={props.change.path} />
            </Show>
          </Show>
        </Show>
      </Show>
    </div>
  )
}
