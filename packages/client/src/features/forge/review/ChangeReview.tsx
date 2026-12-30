// The review of one change: the description's What, Why and How (Review) and the graph of the change (Graph diff).
// The Forge card mounts it under its tabs, in the Forge and in the IDE's Work view (a thread's item). It reads what it
// shows once it is first needed and keeps it while mounted, so switching between its two tabs loads nothing again.

import { createMemo, createSignal, Show, type Component } from 'solid-js'
import type { WorkNode } from '@sovereign/core/forge'
import type { ForgeApi } from '../api.js'
import { createGraphcoderApi, type GraphcoderApi } from '../../graphcoder/api.js'
import { GraphDiff } from './GraphDiff.js'
import { ReviewTab } from './ReviewTab.js'
import { createReviewData } from './review-data.js'
import type { CardTab } from './review-model.js'

const defaultGraphcoder = createGraphcoderApi()

export interface ChangeReviewProps {
  node: WorkNode
  membrane: string
  api: ForgeApi
  graphcoder?: GraphcoderApi
  /** Which tab shows; 'overview' shows nothing (the card's own body is there) */
  tab: CardTab
  /** The Graph diff draws narrow (a phone sheet, or a card that is not expanded) */
  narrow: boolean
  /** The card's size is not set by the tab: a collapsed card gives the graph a fixed height */
  fixedHeight?: boolean
}

export const ChangeReview: Component<ChangeReviewProps> = (props) => {
  const review = createReviewData({
    node: () => props.node,
    membrane: () => props.membrane,
    tab: () => props.tab,
    forge: props.api,
    graphcoder: () => props.graphcoder ?? defaultGraphcoder
  })
  /** The selected review step; it stays across tabs while mounted */
  const [step, setStep] = createSignal('')
  const shown = createMemo(() => props.tab === 'review' || props.tab === 'graph')
  return (
    <Show when={shown()}>
      <Show
        when={props.tab === 'review'}
        fallback={
          <div class="flex min-h-0 flex-1 flex-col text-xs" classList={{ 'min-h-[420px]': !!props.fixedHeight }}>
            <GraphDiff
              data={review}
              node={props.node.structure}
              step={step()}
              onStep={setStep}
              url={props.node.url}
              narrow={props.narrow}
            />
          </div>
        }
      >
        <ReviewTab body={review.body()} />
      </Show>
    </Show>
  )
}
