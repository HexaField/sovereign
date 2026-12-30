// The time horizon and the sort of the Work list, as small dropdowns in the header row (the phone's row with the view
// picker, the desktop's row that ends in it). Native selects, so the keyboard and screen readers work as they do
// anywhere. They read and write the view's stored prefs.

import { For, type Component } from 'solid-js'
import { reviewPrefs } from './prefs.js'
import { HORIZONS, SORTS, type Horizon, type Sort } from './review-model.js'

const Select: Component<{
  label: string
  testId: string
  value: string
  options: ReadonlyArray<{ id: string; label: string }>
  onChange: (value: string) => void
}> = (props) => (
  <label class="relative flex shrink-0 items-center text-xs" style={{ color: 'var(--c-text-muted)' }}>
    <select
      class="cursor-pointer appearance-none rounded border py-1 pr-5 pl-2 text-xs"
      style={{ background: 'var(--c-bg)', color: 'var(--c-text)', 'border-color': 'var(--c-border)' }}
      aria-label={props.label}
      data-testid={props.testId}
      value={props.value}
      onChange={(e) => props.onChange(e.currentTarget.value)}
    >
      <For each={props.options}>
        {(o) => (
          <option value={o.id} selected={props.value === o.id}>
            {o.label}
          </option>
        )}
      </For>
    </select>
    <span class="pointer-events-none absolute right-1.5" aria-hidden="true">
      ▾
    </span>
  </label>
)

export const HorizonSelect: Component = () => (
  <Select
    label="Time horizon"
    testId="review-horizon"
    value={reviewPrefs.horizon()}
    options={HORIZONS}
    onChange={(v) => reviewPrefs.setHorizon(v as Horizon)}
  />
)

export const SortSelect: Component = () => (
  <Select
    label="Sort work"
    testId="work-sort"
    value={reviewPrefs.sort()}
    options={SORTS}
    onChange={(v) => reviewPrefs.setSort(v as Sort)}
  />
)
