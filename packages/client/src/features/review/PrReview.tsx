// The Forge review of one PR, in the IDE: the same Review (What, Why, How) and Graph diff the Forge card shows.

import { createResource, createSignal, Show, type Component } from 'solid-js'
import { createForgeApi } from '../forge/api.js'
import { ChangeReview } from '../forge/review/ChangeReview.js'
import type { CardTab } from '../forge/review/review-model.js'
import type { ReviewPr } from './api.js'
import { BackButton } from './BackButton.js'

const forge = createForgeApi()

export const PrReview: Component<{ pr: ReviewPr; narrow: boolean; onBack?: () => void }> = (props) => {
  const [tab, setTab] = createSignal<CardTab>('review')
  const [node] = createResource(
    () => (props.pr.nodeId && props.pr.membrane ? { id: props.pr.nodeId, membrane: props.pr.membrane } : null),
    async (k) => (await forge.node(k.membrane, k.id)).node
  )
  const tabButton = (id: CardTab, label: string) => (
    <button
      type="button"
      class="cursor-pointer rounded border-none px-2 py-1 text-xs"
      style={{
        background: tab() === id ? 'var(--c-accent)' : 'transparent',
        color: tab() === id ? '#fff' : 'var(--c-text-muted)'
      }}
      onClick={() => setTab(id)}
    >
      {label}
    </button>
  )
  return (
    <div class="flex h-full min-h-0 min-w-0 flex-col" data-testid="review-pr">
      <div class="flex shrink-0 items-center gap-2 border-b border-[var(--c-border)] px-3 py-2 text-xs">
        <Show when={props.onBack}>{(back) => <BackButton onBack={back()} />}</Show>
        <span class="min-w-0 flex-1 truncate font-semibold text-[var(--c-text)]">
          #{props.pr.number} {props.pr.title}
        </span>
        {tabButton('review', 'Review')}
        {tabButton('graph', 'Graph diff')}
      </div>
      <div class="flex min-h-0 flex-1 flex-col overflow-auto">
        <Show
          when={node()}
          fallback={
            <p class="p-4 text-xs text-[var(--c-text-muted)]">
              {!props.pr.nodeId || !props.pr.membrane
                ? 'This PR is not in the Forge yet.'
                : node.error
                  ? 'Could not read this PR.'
                  : 'Loading…'}
            </p>
          }
        >
          {(n) => (
            <ChangeReview node={n()} membrane={props.pr.membrane!} api={forge} tab={tab()} narrow={props.narrow} />
          )}
        </Show>
      </div>
    </div>
  )
}
