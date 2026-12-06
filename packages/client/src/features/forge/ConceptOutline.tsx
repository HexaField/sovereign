// The Tree panel's body in the Concepts axis: the mental-model pages in index order with open/all counts. A click
// picks a page (several may be picked); the canvas, Kanban and Outline then show that page's work.

import { createMemo, For, Show, type Component } from 'solid-js'
import type { ConceptTree, ForgeFilters, WorkNode } from '@sovereign/core'
import { clearConcepts, conceptRows, toggleConcept } from './concept-model.js'

export interface ConceptOutlineProps {
  trees: ConceptTree[]
  nodes: WorkNode[]
  filters: ForgeFilters
  onChange: (f: ForgeFilters) => void
}

const muted = { color: 'var(--c-text-muted)' }

export const ConceptOutline: Component<ConceptOutlineProps> = (props) => {
  const rows = createMemo(() => conceptRows(props.trees, props.nodes))
  const picked = () => new Set(props.filters.concepts ?? [])
  return (
    <div class="flex min-h-0 flex-1 flex-col" data-testid="forge-concepts">
      <div class="flex items-center gap-2 border-b px-3 py-1.5" style={{ 'border-color': 'var(--c-border)' }}>
        <span style={muted}>{picked().size ? `${picked().size} picked` : 'Pick pages to focus on'}</span>
        <span class="flex-1" />
        <Show when={picked().size}>
          <button
            class="rounded border px-2 py-0.5 hover:opacity-80"
            style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
            onClick={() => props.onChange(clearConcepts(props.filters))}
            data-testid="forge-concepts-clear"
          >
            Clear
          </button>
        </Show>
      </div>
      <div class="min-h-0 flex-1 overflow-y-auto py-1" data-testid="forge-concepts-list">
        <Show
          when={rows().length}
          fallback={
            <div class="px-3 py-2" style={muted}>
              No mental-model pages for this membrane.
            </div>
          }
        >
          <For each={rows()}>
            {(r) => (
              <button
                class="flex w-full items-center gap-2 py-0.5 pr-3 text-left hover:bg-[var(--c-hover-bg)]"
                style={{
                  'padding-left': `${12 + r.depth * 14}px`,
                  background: picked().has(r.key) ? 'var(--c-hover-bg)' : undefined,
                  color: picked().has(r.key) ? 'var(--c-accent)' : 'var(--c-text)',
                  'font-style': r.special ? 'italic' : undefined
                }}
                aria-pressed={picked().has(r.key)}
                onClick={() => props.onChange(toggleConcept(props.filters, r.key))}
                data-testid="forge-concepts-row"
                data-key={r.key}
              >
                <span class="min-w-0 flex-1 truncate">{r.title}</span>
                <span class="shrink-0 tabular-nums" style={muted} title="Open items / all items, subpages included">
                  {r.open}/{r.all}
                </span>
              </button>
            )}
          </For>
        </Show>
      </div>
    </div>
  )
}

export default ConceptOutline
