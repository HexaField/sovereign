// A milestone select with where it comes from. The node card's Details tab and the stream card both use it.

import { For, Show, type Component } from 'solid-js'
import type { ForgeMilestone } from '@sovereign/core'

export interface MilestoneFieldProps {
  milestones: ForgeMilestone[]
  /** The milestone id shown: the resolved one for a node, the stream's own tag (or '') for a stream. */
  value: string
  /** What the select offers when `value` is empty ("Inherited"). */
  emptyLabel?: string
  /** Where it comes from, in words ("own tag", "from stream Auth"). */
  source?: string
  warning?: string
  /** The user's own tag is set, so Clear applies. */
  canClear: boolean
  disabled?: boolean
  onSet: (milestone: string | null) => void
  testid: string
}

const field = { 'border-color': 'var(--c-border)', background: 'var(--c-bg)', color: 'var(--c-text)' }
const muted = { color: 'var(--c-text-muted)' }

export const MilestoneField: Component<MilestoneFieldProps> = (props) => (
  <div class="flex flex-col gap-0.5">
    <div class="flex flex-wrap items-center gap-1.5">
      <select
        class="rounded border px-1 py-0.5 text-xs"
        style={field}
        value={props.value}
        disabled={props.disabled}
        onChange={(e) => e.currentTarget.value && props.onSet(e.currentTarget.value)}
        data-testid={props.testid}
      >
        <Show when={!props.value}>
          <option value="">{props.emptyLabel ?? 'None'}</option>
        </Show>
        <For each={props.milestones}>{(m) => <option value={m.id}>{m.name}</option>}</For>
      </select>
      <Show when={props.source}>
        <span style={muted} data-testid={`${props.testid}-source`}>
          {props.source}
        </span>
      </Show>
      <Show when={props.canClear}>
        <button
          class="rounded border px-1.5 py-0.5 text-[11px] disabled:opacity-40"
          style={field}
          disabled={props.disabled}
          onClick={() => props.onSet(null)}
          title="Go back to the inherited milestone"
          data-testid={`${props.testid}-clear`}
        >
          Clear
        </button>
      </Show>
    </div>
    <Show when={props.warning}>
      <span style={{ color: 'var(--c-warning, #f59e0b)' }} data-testid={`${props.testid}-warning`}>
        {props.warning}
      </span>
    </Show>
  </div>
)
