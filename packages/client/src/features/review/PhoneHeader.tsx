// The Review view's phone header: one row, in the workspace's view row, right of the view picker. It holds a compact
// Back (below the PR list), the screen's title and, on the PR screen, the Review / Graph diff tabs. ReviewView
// publishes what the row shows; MobileWorkspace mounts the row.

import { createSignal, Show, type Component } from 'solid-js'
import type { CardTab } from '../forge/review/review-model.js'
import { ViewModeToggle } from '../diff/ViewModeToggle.js'
import { HorizonSelect } from './HorizonSelect.js'

export interface PhoneHeader {
  title: string
  onBack?: () => void
  /** The PR screen: the Review / Graph diff tabs */
  tabs?: boolean
  /** The commit screen: the diff's split / unified toggle */
  viewMode?: boolean
  /** The PR list screen: the time horizon dropdown */
  horizon?: boolean
}

const [phoneHeader, setPhoneHeader] = createSignal<PhoneHeader | null>(null)
const [prTab, setPrTab] = createSignal<CardTab>('review')
export { phoneHeader, setPhoneHeader, prTab, setPrTab }

const TabButton: Component<{ id: CardTab; label: string }> = (props) => (
  <button
    type="button"
    class="shrink-0 cursor-pointer rounded border-none px-2 py-1 text-xs"
    style={{
      background: prTab() === props.id ? 'var(--c-accent)' : 'transparent',
      color: prTab() === props.id ? '#fff' : 'var(--c-text-muted)'
    }}
    onClick={() => setPrTab(props.id)}
  >
    {props.label}
  </button>
)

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
        <Show when={h().horizon}>
          <HorizonSelect />
        </Show>
        <Show when={h().tabs}>
          <TabButton id="review" label="Review" />
          <TabButton id="graph" label="Graph diff" />
        </Show>
        <Show when={h().viewMode}>
          <ViewModeToggle />
        </Show>
      </div>
    )}
  </Show>
)
