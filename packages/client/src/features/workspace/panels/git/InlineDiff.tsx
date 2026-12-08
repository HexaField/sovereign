import type { Component } from 'solid-js'
import { Show, For } from 'solid-js'
import type { ScmResource } from '../../../scm/store.js'
import type { ScmFileDiff, ScmHunk } from '../../../scm/types.js'

/** The text lines of a file diff: each hunk's `@@` line, then its lines. */
export function inlineDiffLines(diff: ScmFileDiff): string[] {
  if (diff.binary) return ['Binary file']
  if (diff.hunks.length === 0) return ['(no changes)']
  const out: string[] = []
  for (const h of diff.hunks) {
    out.push(hunkHeaderLine(h))
    out.push(...h.lines)
  }
  return out
}

export function hunkHeaderLine(h: ScmHunk): string {
  return h.header.startsWith('@@')
    ? h.header
    : `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${h.header}`.trimEnd()
}

export function inlineLineClass(line: string): string {
  if (line.startsWith('+')) return 'text-[var(--c-success,#22c55e)] bg-[rgba(34,197,94,0.08)]'
  if (line.startsWith('-')) return 'text-[var(--c-error,#ef4444)] bg-[rgba(239,68,68,0.08)]'
  if (line.startsWith('@@')) return 'text-[var(--c-accent)]'
  return 'text-[var(--c-text)]'
}

/** The Git tab's inline diff of one file, from the store. */
export const InlineDiff: Component<{ path: string; diff: ScmResource<ScmFileDiff>; onClose: () => void }> = (props) => (
  <div class="mt-1 rounded border border-[var(--c-border)] bg-[var(--c-bg)]">
    <div class="flex items-center justify-between border-b border-[var(--c-border)] px-2 py-1">
      <span class="truncate text-[10px] font-medium text-[var(--c-text-heading)]">{props.path}</span>
      <button
        class="cursor-pointer border-none bg-transparent text-xs text-[var(--c-text-muted)]"
        onClick={() => props.onClose()}
      >
        ✕
      </button>
    </div>
    <div class="max-h-[300px] overflow-auto">
      <Show when={props.diff.loading() && !props.diff()}>
        <p class="p-2 text-xs text-[var(--c-text-muted)]">Loading…</p>
      </Show>
      <Show when={props.diff.error() && !props.diff()}>
        <p class="p-2 text-xs text-[var(--c-text-muted)]">Failed to load diff</p>
      </Show>
      <Show when={props.diff()}>
        {(d) => (
          <pre class="m-0 p-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-[var(--c-text)]">
            <For each={inlineDiffLines(d())}>{(line) => <div class={inlineLineClass(line)}>{line}</div>}</For>
          </pre>
        )}
      </Show>
    </div>
  </div>
)
