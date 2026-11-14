import { Show, For, createSignal } from 'solid-js'
import type { CommitInfo } from './store.js'
import { UNCOMMITTED } from './diff-model.js'

/** "5m ago", "3h ago", "yesterday", else a short date. */
export function formatDate(dateStr: string, now = Date.now()): string {
  const d = new Date(dateStr)
  if (Number.isNaN(d.getTime())) return dateStr
  const diffMs = now - d.getTime()
  const diffH = diffMs / (1000 * 60 * 60)
  if (diffH < 1) return `${Math.max(1, Math.round(diffMs / (1000 * 60)))}m ago`
  if (diffH < 24) return `${Math.round(diffH)}h ago`
  if (diffH < 48) return 'yesterday'
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

const entry = 'flex w-full cursor-pointer items-center gap-1.5 border-none border-l-2 px-3 py-1 text-left text-[11px]'
const activeEntry = 'border-l-[var(--c-accent)] bg-[var(--c-hover-bg)] text-[var(--c-accent)]'
const idleEntry = 'border-l-transparent bg-transparent text-[var(--c-text-muted)]'

/** "All commits", each commit, and "Uncommitted changes" (expanded by default). */
export function CommitList(props: {
  commits: CommitInfo[]
  selected: string | null
  onSelect: (hash: string | null) => void
}) {
  const [expanded, setExpanded] = createSignal(true)
  return (
    <div class="shrink-0 border-b border-[var(--c-border)]">
      <button
        onClick={() => setExpanded(!expanded())}
        class="flex w-full cursor-pointer items-center gap-1.5 border-b border-none border-[var(--c-border)] bg-[var(--c-bg-raised)] px-3 py-1.5 text-left text-[10px] font-semibold tracking-[0.5px] text-[var(--c-text-muted)] uppercase"
      >
        <span>{expanded() ? '▾' : '▸'}</span>
        <span>Commits ({props.commits.length})</span>
      </button>
      <Show when={expanded()}>
        <div class="max-h-[40vh] overflow-auto py-0.5">
          <button onClick={() => props.onSelect(null)} class={`${entry} ${!props.selected ? activeEntry : idleEntry}`}>
            All commits
          </button>
          <For each={props.commits}>
            {(commit) => {
              const active = () => props.selected === commit.hash
              return (
                <button
                  onClick={() => props.onSelect(active() ? null : commit.hash)}
                  class="flex w-full cursor-pointer flex-col gap-px border-l-2 border-none px-3 py-1 text-left text-[var(--c-text)]"
                  classList={{
                    'border-l-[var(--c-accent)] bg-[var(--c-hover-bg)]': active(),
                    'border-l-transparent bg-transparent': !active()
                  }}
                  title={`${commit.hash}\n${commit.author} — ${commit.date}`}
                >
                  <div class="flex items-center gap-1.5">
                    <span
                      class="shrink-0 font-mono text-[10px]"
                      classList={{ 'text-[var(--c-accent)]': active(), 'text-[#818cf8]': !active() }}
                    >
                      {commit.shortHash}
                    </span>
                    <span
                      class="truncate text-[11px]"
                      classList={{ 'font-medium': active(), 'font-normal': !active() }}
                    >
                      {commit.message}
                    </span>
                  </div>
                  <div class="flex items-center gap-1.5 text-[9px] text-[var(--c-text-muted)]">
                    <span>{commit.author}</span>
                    <span>{formatDate(commit.date)}</span>
                  </div>
                </button>
              )
            }}
          </For>
          <button
            onClick={() => props.onSelect(props.selected === UNCOMMITTED ? null : UNCOMMITTED)}
            class={`${entry} border-t border-t-[var(--c-border)] italic ${props.selected === UNCOMMITTED ? activeEntry : idleEntry}`}
          >
            Uncommitted changes
          </button>
        </div>
      </Show>
    </div>
  )
}
