import { createMemo, For, Show } from 'solid-js'
import type { DiffHunk, DiffLine } from './diff-parser.js'
import { highlightLine } from './highlight.js'
import { pairLinesForSplit } from './split-pairs.js'

export function lineBgClass(type: DiffLine['type']): string {
  if (type === 'add') return 'bg-[rgba(34,197,94,0.12)]'
  if (type === 'del') return 'bg-[rgba(239,68,68,0.12)]'
  return 'bg-transparent'
}

export function gutterBgClass(type: DiffLine['type']): string {
  if (type === 'add') return 'bg-[rgba(34,197,94,0.22)]'
  if (type === 'del') return 'bg-[rgba(239,68,68,0.22)]'
  return 'bg-transparent'
}

export function linePrefix(type: DiffLine['type']): string {
  if (type === 'add') return '+'
  if (type === 'del') return '-'
  if (type === 'header') return ''
  return ' '
}

const row = 'flex overflow-x-auto text-xs leading-5 whitespace-pre'
const gutter = 'text-right pr-2 text-[11px] text-[var(--c-text-muted)] opacity-70 select-none'

function HunkHeader(props: { hunk: DiffHunk }) {
  return (
    <div class="border-b border-[var(--c-border)] bg-[rgba(99,102,241,0.06)] px-4 py-1 text-[11px] text-[var(--c-text-muted)]">
      @@ -{props.hunk.oldStart},{props.hunk.oldCount} +{props.hunk.newStart},{props.hunk.newCount} @@{' '}
      {props.hunk.header}
    </div>
  )
}

function UnifiedLineRow(props: { line: DiffLine; filePath: string }) {
  const t = () => props.line.type
  return (
    <div class={`${row} ${lineBgClass(t())}`}>
      <span class={`w-12 min-w-12 ${gutter} ${gutterBgClass(t())}`}>{props.line.oldLine ?? ''}</span>
      <span class={`w-12 min-w-12 ${gutter} ${gutterBgClass(t())}`}>{props.line.newLine ?? ''}</span>
      <span
        class="w-4 min-w-4 text-center font-bold select-none"
        classList={{
          'text-[#22c55e]': t() === 'add',
          'text-[#ef4444]': t() === 'del',
          'text-[var(--c-text-muted)]': t() !== 'add' && t() !== 'del'
        }}
      >
        {linePrefix(t())}
      </span>
      <span class="pr-4" innerHTML={highlightLine(props.line.content, props.filePath)} />
    </div>
  )
}

function SplitHalfRow(props: { line: DiffLine | null; side: 'old' | 'new'; filePath: string }) {
  return (
    <Show
      when={props.line}
      fallback={
        <div class={`${row} min-h-5 bg-[rgba(107,114,128,0.04)]`}>
          <span class="w-10 min-w-10 pr-2 text-right text-[11px] select-none" />
          <span class="flex-1" />
        </div>
      }
    >
      {(line) => (
        <div class={`${row} ${lineBgClass(line().type)}`}>
          <span class={`w-10 min-w-10 ${gutter} ${gutterBgClass(line().type)}`}>
            {(props.side === 'old' ? line().oldLine : line().newLine) ?? ''}
          </span>
          <span class="pr-2 pl-1" innerHTML={highlightLine(line().content, props.filePath)} />
        </div>
      )}
    </Show>
  )
}

export function UnifiedHunks(props: { hunks: DiffHunk[]; filePath: string }) {
  return (
    <For each={props.hunks}>
      {(hunk) => (
        <div>
          <HunkHeader hunk={hunk} />
          <For each={hunk.lines}>{(line) => <UnifiedLineRow line={line} filePath={props.filePath} />}</For>
        </div>
      )}
    </For>
  )
}

export function SplitHunks(props: { hunks: DiffHunk[]; filePath: string }) {
  return (
    <For each={props.hunks}>
      {(hunk) => {
        const pairs = createMemo(() => pairLinesForSplit(hunk.lines))
        return (
          <div>
            <HunkHeader hunk={hunk} />
            <div class="flex">
              <div class="min-w-0 flex-1 border-r border-[var(--c-border)]" data-side="old">
                <For each={pairs()}>{(p) => <SplitHalfRow line={p.left} side="old" filePath={props.filePath} />}</For>
              </div>
              <div class="min-w-0 flex-1" data-side="new">
                <For each={pairs()}>{(p) => <SplitHalfRow line={p.right} side="new" filePath={props.filePath} />}</For>
              </div>
            </div>
          </div>
        )
      }}
    </For>
  )
}
