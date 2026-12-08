import type { Component } from 'solid-js'
import { Show, For } from 'solid-js'
import type { CommitInfo } from '../git-panel-load.js'
import { SectionHeader } from './FileSection.js'

/** "just now", "5m ago", "3h ago", "2d ago", "4mo ago", "1y ago". */
export function relativeTime(dateStr: string, now = Date.now()): string {
  const diffSec = Math.floor((now - new Date(dateStr).getTime()) / 1000)
  if (diffSec < 60) return 'just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffH = Math.floor(diffMin / 60)
  if (diffH < 24) return `${diffH}h ago`
  const diffD = Math.floor(diffH / 24)
  if (diffD < 30) return `${diffD}d ago`
  const diffMo = Math.floor(diffD / 30)
  if (diffMo < 12) return `${diffMo}mo ago`
  return `${Math.floor(diffMo / 12)}y ago`
}

/** The Git tab's commit log (collapsed by default). */
export const CommitLog: Component<{ commits: CommitInfo[]; collapsed: boolean; onToggle: () => void }> = (props) => (
  <div>
    <SectionHeader label="Commits" count={props.commits.length} collapsed={props.collapsed} onToggle={props.onToggle} />
    <Show when={!props.collapsed}>
      <Show
        when={props.commits.length > 0}
        fallback={<p class="px-1 py-1 text-[10px] text-[var(--c-text-muted)]">No commits loaded</p>}
      >
        <div class="flex flex-col">
          <For each={props.commits}>
            {(c) => (
              <div
                class="flex items-baseline gap-1.5 rounded px-1 py-0.5 text-[10px]"
                title={`${c.hash}\n${c.author}\n${c.date}`}
              >
                <span class="shrink-0 font-mono text-[10px] text-[var(--c-text-muted)]">{c.shortHash}</span>
                <span class="min-w-0 flex-1 truncate text-[var(--c-text)]">{c.message}</span>
                <span class="shrink-0 text-[9px] text-[var(--c-text-muted)]">{relativeTime(c.date)}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </Show>
  </div>
)
