// A milestone select with where it comes from. The node card's Plan section and the stream card both use it.
// Its empty choice clears the own tag.

import { For, Show, type Component } from 'solid-js'
import type { ForgeMilestone } from '@sovereign/core'

export interface MilestoneFieldProps {
  milestones: ForgeMilestone[]
  /** The milestone id shown: the resolved one for a node, the stream's own tag for a stream; '' for none. */
  value: string
  /** The empty choice, which clears the own tag ("Not scheduled"). */
  noneLabel: string
  /** The empty choice cannot take effect (the milestone comes from a stream, not an own tag): it is disabled. */
  noneDisabled?: boolean
  /** Where it comes from, in words ("own tag", "from Auth"). */
  source?: string
  disabled?: boolean
  onSet: (milestone: string | null) => void
  testid: string
}

const field = { 'border-color': 'var(--c-border)', background: 'var(--c-bg)', color: 'var(--c-text)' }
const muted = { color: 'var(--c-text-muted)' }

export const MilestoneField: Component<MilestoneFieldProps> = (props) => (
  <div class="flex flex-wrap items-center gap-1.5">
    <select
      class="max-w-full min-w-0 rounded border px-1 py-0.5 text-xs"
      style={field}
      value={props.value}
      disabled={props.disabled}
      onChange={(e) => props.onSet(e.currentTarget.value || null)}
      data-testid={props.testid}
    >
      <option
        value=""
        disabled={props.noneDisabled}
        title={props.noneDisabled ? 'It comes from its stream: change the stream’s milestone' : undefined}
      >
        {props.noneLabel}
      </option>
      <For each={props.milestones}>{(m) => <option value={m.id}>{m.name}</option>}</For>
    </select>
    <Show when={props.source}>
      <span style={muted} data-testid={`${props.testid}-source`}>
        {props.source}
      </span>
    </Show>
  </div>
)
