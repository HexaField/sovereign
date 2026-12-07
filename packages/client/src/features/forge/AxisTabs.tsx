// Goals | Concepts: the Tree panel's two tabs and the Outline's two groupings.

import { For, type Component } from 'solid-js'
import type { Axis } from './concept-model.js'

export interface AxisTabsProps {
  value: Axis
  onChange: (a: Axis) => void
  /** The Goals tab's text ("Goals (12)"); "Goals" by default. */
  goalsLabel?: string
  /** Prefix of each tab's test id: `<testid>-goals`, `<testid>-concepts`. */
  testid: string
}

export const AxisTabs: Component<AxisTabsProps> = (props) => (
  <div class="flex" role="tablist" data-testid={props.testid}>
    <For each={['goals', 'concepts'] as const}>
      {(a, i) => (
        <button
          class={`border px-2 py-0.5 text-xs transition-colors hover:bg-[var(--c-hover-bg)] ${i() === 0 ? 'rounded-l' : "-ml-px rounded-r"}`}
          style={{
            background: 'var(--c-bg)',
            ...(props.value === a
              ? { color: 'var(--c-accent)', 'border-color': 'var(--c-accent)', 'z-index': 1 }
              : { color: 'var(--c-text)', 'border-color': 'var(--c-border)' })
          }}
          role="tab"
          aria-selected={props.value === a}
          onClick={() => props.onChange(a)}
          data-testid={`${props.testid}-${a}`}
        >
          {a === 'goals' ? (props.goalsLabel ?? 'Goals') : 'Concepts'}
        </button>
      )}
    </For>
  </div>
)
