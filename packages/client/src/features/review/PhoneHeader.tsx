// The Work view's phone header: one row, in the workspace's view row, right of the view picker. It holds a compact
// Back (below the list), the screen's title and the screen's controls: the sort and horizon on the list, the diff's
// split / unified toggle on a commit, and what the view adds at the end (the list's Graph button, an item's Move and
// Release). ReviewView publishes what the row shows; MobileWorkspace mounts the row.

import { createSignal, Show, type Component, type JSX } from 'solid-js'
import { ViewModeToggle } from '../diff/ViewModeToggle.js'
import { HorizonSelect, SortSelect } from './HorizonSelect.js'

export interface PhoneHeader {
  title: string
  onBack?: () => void
  /** The commit screen: the diff's split / unified toggle */
  viewMode?: boolean
  /** The list screen: the sort and the time horizon dropdowns */
  list?: boolean
  /** An opened stack's list: it keeps Priority order, so the row has no sort and the title keeps its room */
  stack?: boolean
  /** Controls at the row's end, drawn by the row */
  end?: () => JSX.Element
}

const [phoneHeader, setPhoneHeader] = createSignal<PhoneHeader | null>(null)
export { phoneHeader, setPhoneHeader }

export const PhoneHeaderContent: Component = () => (
  <Show when={phoneHeader()}>
    {(h) => (
      <div class="flex h-full min-w-0 flex-1 items-center gap-1 pr-2" data-testid="review-header">
        <Show when={h().onBack}>
          {(back) => (
            <button
              type="button"
              aria-label="Back"
              class="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded border-none bg-transparent text-lg leading-none text-[var(--c-text)]"
              onClick={() => back()()}
            >
              ‹
            </button>
          )}
        </Show>
        <span class="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--c-text)]" data-testid="review-title">
          {h().title}
        </span>
        <Show when={h().list}>
          <Show when={!h().stack}>
            <SortSelect />
          </Show>
          <HorizonSelect />
        </Show>
        <Show when={h().viewMode}>
          <ViewModeToggle />
        </Show>
        {/* Keyed: each screen publishes its own `end`, and a new one must draw anew */}
        <Show when={h().end} keyed>
          {(end) => end()}
        </Show>
      </div>
    )}
  </Show>
)
