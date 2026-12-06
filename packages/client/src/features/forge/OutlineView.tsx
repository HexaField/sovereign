// The Outline mode: the work as a text tree, `label …… State (#1705, we#472)`, in the Goals or the Concepts axis.
// Done items fold under their parent; a line opens its node card; "Copy as text" copies the tree.

import { createMemo, createSignal, For, Show, type Component } from 'solid-js'
import type { Axis } from './concept-model.js'
import {
  itemCount,
  outlineLines,
  outlineText,
  outlineTitle,
  type OutlineInput,
  type OutlineLine
} from './outline-model.js'

export interface OutlineViewProps {
  axis: Axis
  /** What the outline shows, apart from which folds are open (this view keeps those). */
  input: () => Omit<OutlineInput, 'openFolds' | 'axis'>
  /** Heads the copied text: the membrane or view name. */
  scope: string
  selectedId: () => string | null
  onSelect: (id: string) => void
}

const muted = { color: 'var(--c-text-muted)' }

const OutlineView: Component<OutlineViewProps> = (props) => {
  const [openFolds, setOpenFolds] = createSignal<Set<string>>(new Set())
  const [copied, setCopied] = createSignal<'' | 'done' | 'failed'>('')
  const lines = createMemo(() => outlineLines({ ...props.input(), axis: props.axis, openFolds: openFolds() }))

  const toggle = (key: string): void => {
    const next = new Set(openFolds())
    if (!next.delete(key)) next.add(key)
    setOpenFolds(next)
  }

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(outlineText(outlineTitle(props.axis), props.scope, lines()))
      setCopied('done')
    } catch {
      setCopied('failed')
    }
    setTimeout(() => setCopied(''), 2000)
  }

  const click = (l: OutlineLine): void => {
    if (l.kind === 'item') props.onSelect(l.key)
    else if (l.kind === 'fold') toggle(l.key)
  }

  return (
    <div
      class="absolute inset-0 z-[5] flex flex-col overflow-hidden"
      style={{ background: 'var(--c-bg)' }}
      data-testid="forge-outline"
    >
      <div
        class="flex shrink-0 items-center gap-2 border-b px-3 py-1 text-xs"
        style={{ 'border-color': 'var(--c-border)' }}
      >
        <span class="font-semibold">{outlineTitle(props.axis)}</span>
        <span style={muted} data-testid="forge-outline-count">
          {itemCount(lines())} items
        </span>
        <span class="flex-1" />
        <Show when={copied()}>
          <span style={muted} data-testid="forge-outline-copied">
            {copied() === 'done' ? 'Copied' : 'Could not copy'}
          </span>
        </Show>
        <button
          class="rounded border px-2 py-0.5 hover:bg-[var(--c-hover-bg)]"
          style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
          onClick={() => void copy()}
          data-testid="forge-outline-copy"
        >
          Copy as text
        </button>
      </div>
      <div class="min-h-0 flex-1 overflow-auto px-3 py-2 font-mono text-xs leading-6">
        <Show when={lines().length} fallback={<div style={muted}>Nothing to show.</div>}>
          <For each={lines()}>
            {(l) => (
              <div
                class="flex items-baseline whitespace-pre"
                classList={{ 'cursor-pointer hover:bg-[var(--c-hover-bg)]': l.kind !== 'group' }}
                style={{
                  background: l.kind === 'item' && props.selectedId() === l.key ? 'var(--c-hover-bg)' : undefined,
                  color: l.kind === 'fold' ? 'var(--c-text-muted)' : 'var(--c-text)',
                  'font-weight': l.kind === 'group' ? '600' : undefined
                }}
                onClick={() => click(l)}
                data-testid={`forge-outline-${l.kind}`}
                data-key={l.key}
              >
                <span style={muted}>{l.pre}</span>
                <span class="max-w-[60%] truncate">{l.name}</span>
                <Show when={l.right}>
                  <span
                    class="mx-1 min-w-4 flex-1 translate-y-[-3px] border-b border-dotted"
                    style={{ 'border-color': 'var(--c-text-muted)' }}
                  />
                  <span class="shrink-0">{l.right}</span>
                </Show>
                <Show when={l.milestone}>
                  <span class="ml-2 shrink-0" style={muted}>
                    {l.milestone}
                  </span>
                </Show>
              </div>
            )}
          </For>
        </Show>
      </div>
    </div>
  )
}

export default OutlineView
