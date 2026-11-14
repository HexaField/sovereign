import { Show, For } from 'solid-js'
import type { ScmChange } from '../scm/types.js'
import { fileDir, fileName } from '../scm/model.js'

export function statusIcon(status: ScmChange['status']): string {
  switch (status) {
    case 'added':
    case 'untracked':
      return '+'
    case 'deleted':
      return '−'
    case 'renamed':
      return '→'
    case 'conflicted':
      return '!'
    default:
      return '~'
  }
}

export function statusIconClass(status: ScmChange['status']): string {
  switch (status) {
    case 'added':
    case 'untracked':
      return 'text-[#22c55e]'
    case 'deleted':
    case 'conflicted':
      return 'text-[#ef4444]'
    case 'renamed':
      return 'text-[#a78bfa]'
    default:
      return 'text-[#eab308]'
  }
}

/** "Files (n)", "All files", and one row per changed file with its +/− counts. */
export function FileList(props: {
  files: ScmChange[]
  loading: boolean
  selected: string | null
  onSelect: (path: string | null) => void
}) {
  return (
    <div class="py-0.5">
      <Show when={props.files.length > 0}>
        <div class="px-3 pt-1 pb-0.5 text-[10px] font-semibold tracking-[0.5px] text-[var(--c-text-muted)] uppercase">
          Files ({props.files.length})
        </div>
      </Show>
      <button
        onClick={() => props.onSelect(null)}
        class="flex w-full cursor-pointer items-center gap-1.5 border-none px-3 py-1 text-left text-[11px]"
        classList={{
          'bg-[var(--c-hover-bg)] text-[var(--c-accent)]': !props.selected,
          'bg-transparent text-[var(--c-text-muted)]': !!props.selected
        }}
      >
        All files
      </button>
      <Show
        when={!props.loading || props.files.length > 0}
        fallback={<div class="px-3 py-2 text-[11px] text-[var(--c-text-muted)]">Loading files…</div>}
      >
        <For each={props.files}>
          {(file) => (
            <button
              onClick={() => props.onSelect(file.path)}
              class="flex w-full cursor-pointer items-center gap-1 border-none px-3 py-[3px] text-left text-[11px] leading-[1.4] text-[var(--c-text)]"
              classList={{
                'bg-[var(--c-hover-bg)]': props.selected === file.path,
                'bg-transparent': props.selected !== file.path
              }}
              title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
              data-path={file.path}
            >
              <span class={`w-3 shrink-0 text-center font-mono text-xs font-bold ${statusIconClass(file.status)}`}>
                {statusIcon(file.status)}
              </span>
              <span class="min-w-0 truncate">
                <span class="text-[10px] text-[var(--c-text-muted)]">{fileDir(file.path)}</span>
                <span class="font-medium">{fileName(file.path)}</span>
              </span>
              <span class="ml-auto flex shrink-0 gap-[3px] font-mono text-[9px]">
                <Show when={file.additions > 0}>
                  <span class="text-[#22c55e]">+{file.additions}</span>
                </Show>
                <Show when={file.deletions > 0}>
                  <span class="text-[#ef4444]">-{file.deletions}</span>
                </Show>
              </span>
            </button>
          )}
        </For>
      </Show>
    </div>
  )
}
