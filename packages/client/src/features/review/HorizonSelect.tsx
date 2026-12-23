// The time horizon of the PR list, as a small dropdown in the header row (the phone's row with the view picker, the
// desktop's row with the Files / Review tabs). A native select, so the keyboard and screen readers work as they do
// anywhere. It reads and writes the Review view's stored prefs.

import { For, type Component } from 'solid-js'
import { reviewPrefs } from './prefs.js'
import { HORIZONS, type Horizon } from './review-model.js'

export const HorizonSelect: Component = () => (
  <label class="relative flex shrink-0 items-center text-xs" style={{ color: 'var(--c-text-muted)' }}>
    <select
      class="cursor-pointer appearance-none rounded border py-1 pr-5 pl-2 text-xs"
      style={{ background: 'var(--c-bg)', color: 'var(--c-text)', 'border-color': 'var(--c-border)' }}
      aria-label="Time horizon"
      data-testid="review-horizon"
      value={reviewPrefs.horizon()}
      onChange={(e) => reviewPrefs.setHorizon(e.currentTarget.value as Horizon)}
    >
      <For each={HORIZONS}>
        {(h) => (
          <option value={h.id} selected={reviewPrefs.horizon() === h.id}>
            {h.label}
          </option>
        )}
      </For>
    </select>
    <span class="pointer-events-none absolute right-1.5" aria-hidden="true">
      ▾
    </span>
  </label>
)
