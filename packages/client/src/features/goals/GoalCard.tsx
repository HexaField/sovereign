// One goal card (plan §5.1): title and state chip, the state line, the progress bar, what needs attention,
// "since you looked" and the markers. The intention is not on the card; the drill-down reads it live.

import { For, Show, type Component } from 'solid-js'
import type { GoalStatus } from '@sovereign/core'
import { attentionOf, isUnsure, progressWords, STATUS_LABEL, type Attention, type Goal } from './goal-model.js'

export const STATUS_COLOR: Record<GoalStatus, string> = {
  not_started: 'var(--c-text-muted)',
  on_track: 'var(--c-accent)',
  blocked: 'var(--c-danger)',
  drifted: 'var(--c-warning)',
  done: 'var(--c-success)',
  paused: 'var(--c-text-muted)'
}

export const StatusChip: Component<{ status: GoalStatus }> = (props) => (
  <span
    class="shrink-0 rounded-full border px-2 py-0.5 text-[11px] whitespace-nowrap"
    style={{ color: STATUS_COLOR[props.status], 'border-color': STATUS_COLOR[props.status] }}
    data-testid="goal-chip"
  >
    {STATUS_LABEL[props.status]}
  </span>
)

const ATTENTION_MARK: Record<Attention['kind'], string> = {
  blocker: 'Blocked by',
  drift: 'Drift',
  question: 'Question'
}

const Marker: Component<{ text: string }> = (props) => (
  <span
    class="rounded-full px-2 py-0.5 text-[11px]"
    style={{ background: 'var(--c-hover-bg-strong)', color: 'var(--c-text-muted)' }}
    data-testid="goal-marker"
  >
    {props.text}
  </span>
)

export const ProgressBar: Component<{ goal: Goal }> = (props) => {
  const pct = (n: number) => (props.goal.progressTotal ? (n / props.goal.progressTotal) * 100 : 0)
  return (
    <div
      class="flex h-1.5 w-full overflow-hidden rounded-full"
      style={{ background: 'var(--c-hover-bg-strong)' }}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={props.goal.progressTotal}
      aria-valuenow={props.goal.progressDone}
    >
      <div style={{ width: `${pct(props.goal.progressDone)}%`, background: 'var(--c-success)' }} />
      <div style={{ width: `${pct(props.goal.progressBlocked)}%`, background: 'var(--c-danger)' }} />
    </div>
  )
}

export const GoalCardView: Component<{
  goal: Goal
  since?: string
  selected?: boolean
  onOpen: () => void
}> = (props) => {
  const words = () => progressWords(props.goal)
  const line = () => props.goal.assessment?.stateLine
  return (
    <button
      type="button"
      class="flex min-h-11 w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg border p-3 text-left"
      style={{
        'border-color': props.selected ? 'var(--c-accent)' : 'var(--c-border)',
        background: 'var(--c-bg-raised)',
        color: 'var(--c-text)'
      }}
      onClick={() => props.onOpen()}
      data-testid="goal-card"
      data-goal={props.goal.id}
    >
      <span class="flex min-w-0 items-start justify-between gap-2">
        <span class="min-w-0 text-sm font-semibold break-words" data-testid="goal-title">
          {props.goal.title}
        </span>
        <StatusChip status={props.goal.status} />
      </span>
      <span
        class="text-xs break-words"
        style={{ color: line() ? 'var(--c-text)' : 'var(--c-text-muted)' }}
        data-testid="goal-line"
      >
        {line() || 'No summary yet.'}
      </span>
      <ProgressBar goal={props.goal} />
      <span class="flex flex-wrap gap-x-3 text-[11px]" style={{ color: 'var(--c-text-muted)' }}>
        <span data-testid="goal-progress">{words().done}</span>
        <Show when={words().blocked}>
          <span style={{ color: 'var(--c-danger)' }} data-testid="goal-blocked">
            {words().blocked}
          </span>
        </Show>
      </span>
      <Show when={attentionOf(props.goal).length}>
        <span class="flex min-w-0 flex-col gap-0.5" data-testid="goal-attention">
          <For each={attentionOf(props.goal).slice(0, 2)}>
            {(a) => (
              <span class="text-[11px] break-words" style={{ color: 'var(--c-text-secondary)' }}>
                <span style={{ color: a.kind === 'blocker' ? 'var(--c-danger)' : 'var(--c-warning)' }}>
                  {ATTENTION_MARK[a.kind]}:{' '}
                </span>
                {a.text}
              </span>
            )}
          </For>
        </span>
      </Show>
      <Show when={props.since}>
        <span class="text-[11px] font-medium" style={{ color: 'var(--c-accent)' }} data-testid="goal-since">
          {props.since}
        </span>
      </Show>
      <Show when={props.goal.behind || isUnsure(props.goal)}>
        <span class="flex flex-wrap gap-1.5">
          <Show when={props.goal.behind}>
            <Marker text="Updating" />
          </Show>
          <Show when={isUnsure(props.goal)}>
            <Marker text="Not sure yet" />
          </Show>
        </span>
      </Show>
    </button>
  )
}
