import type { Component, JSX } from 'solid-js'
import { Show, For } from 'solid-js'
import type { ScmChange } from '../../../scm/types.js'
import { fileDir, fileName } from '../../../scm/model.js'

export function statusBadge(s: ScmChange['status']): string {
  switch (s) {
    case 'added':
      return 'A'
    case 'deleted':
      return 'D'
    case 'renamed':
      return 'R'
    case 'conflicted':
      return 'U'
    case 'untracked':
      return '?'
    default:
      return 'M'
  }
}

export function statusClass(s: ScmChange['status']): string {
  switch (s) {
    case 'added':
      return 'text-[var(--c-success,#22c55e)]'
    case 'deleted':
    case 'conflicted':
      return 'text-[var(--c-error,#ef4444)]'
    default:
      return 'text-[var(--c-warning,#f59e0b)]'
  }
}

const rowButton =
  'shrink-0 rounded border border-[var(--c-border)] bg-[var(--c-bg)] px-1.5 py-0.5 text-[10px] font-bold opacity-0 transition-opacity group-hover:opacity-100'

export const FileRow: Component<{
  change: ScmChange
  /** Show the A/M/D badge (untracked rows have none). */
  badge?: boolean
  textClass: string
  active?: boolean
  onStage?: () => void
  onUnstage?: () => void
  onOpen: () => void
}> = (props) => (
  <div
    class="group flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-xs hover:bg-black/10"
    classList={{ 'bg-black/10': !!props.active }}
    data-path={props.change.path}
    onClick={() => props.onOpen()}
  >
    <Show when={props.badge !== false}>
      <span class={`w-4 shrink-0 text-center font-mono text-[10px] font-bold ${statusClass(props.change.status)}`}>
        {statusBadge(props.change.status)}
      </span>
    </Show>
    <div class={`min-w-0 flex-1 truncate ${props.textClass}`} title={props.change.path}>
      <span class="text-[0.6rem] text-[var(--c-text-muted)]">{fileDir(props.change.path)}</span>
      {fileName(props.change.path)}
    </div>
    <Show when={props.onStage}>
      <button
        class={`${rowButton} text-[var(--c-success,#22c55e)]`}
        onClick={(e) => {
          e.stopPropagation()
          props.onStage!()
        }}
        title="Stage"
      >
        +
      </button>
    </Show>
    <Show when={props.onUnstage}>
      <button
        class={`${rowButton} text-[var(--c-error,#ef4444)]`}
        onClick={(e) => {
          e.stopPropagation()
          props.onUnstage!()
        }}
        title="Unstage"
      >
        −
      </button>
    </Show>
  </div>
)

/** Collapsible section header (VS Code style). */
export const SectionHeader: Component<{
  label: string
  count: number
  collapsed: boolean
  onToggle: () => void
  colorClass?: string
  actionLabel?: string
  onAction?: () => void
}> = (props) => (
  <div class="flex items-center justify-between px-1 py-1">
    <button
      class={`flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-[10px] font-semibold tracking-wide uppercase ${props.colorClass ?? 'text-[var(--c-text-muted)]'}`}
      onClick={() => props.onToggle()}
    >
      <span
        class="inline-block text-[8px] transition-transform duration-150"
        classList={{ 'rotate-90': !props.collapsed }}
      >
        ▶
      </span>
      {props.label} ({props.count})
    </button>
    <Show when={props.actionLabel && props.onAction}>
      <button
        class="cursor-pointer border-none bg-transparent text-[10px] text-[var(--c-text-muted)]"
        onClick={() => props.onAction!()}
      >
        {props.actionLabel}
      </button>
    </Show>
  </div>
)

/** A header and its rows; nothing when the section is empty. */
export const FileSection: Component<{
  label: string
  files: ScmChange[]
  collapsed: boolean
  onToggle: () => void
  colorClass: string
  actionLabel?: string
  onAction?: () => void
  row: (change: ScmChange) => JSX.Element
}> = (props) => (
  <Show when={props.files.length > 0}>
    <div>
      <SectionHeader
        label={props.label}
        count={props.files.length}
        collapsed={props.collapsed}
        onToggle={props.onToggle}
        colorClass={props.colorClass}
        actionLabel={props.actionLabel}
        onAction={props.onAction}
      />
      <Show when={!props.collapsed}>
        <For each={props.files}>{(f) => props.row(f)}</For>
      </Show>
    </div>
  </Show>
)
