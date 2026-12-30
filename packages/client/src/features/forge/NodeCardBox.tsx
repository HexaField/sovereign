// Where a node's card sits: a side box on the canvas (a bottom sheet on a
// phone). A change card is collapsed (the side box) or expanded (over the whole
// panel area; the full phone screen). The size is its own choice and does not
// follow the tab. The chosen tab and the size are remembered for the next card.

import { createSignal, splitProps, type Component } from 'solid-js'
import NodeCard, { type NodeCardProps } from './NodeCard.js'
import {
  hasReviewTabs,
  loadCardExpanded,
  loadCardTab,
  saveCardExpanded,
  saveCardTab,
  type CardTab
} from './review/review-model.js'

export interface NodeCardBoxProps extends Omit<NodeCardProps, 'tab' | 'onTab' | 'sheet'> {
  /** Phone layout: a bottom sheet */
  narrow?: boolean
  /** Fill the pane with any card, with no size button, whatever size was saved (the Work view's card has its pane to itself). */
  expand?: boolean
}

/** Where a node or stream card opens: a side box on desktop, a bottom sheet on a phone. */
export const sideBoxClass = (narrow?: boolean): string =>
  narrow
    ? 'absolute inset-x-0 top-[18%] bottom-0 z-20 flex flex-col overflow-hidden rounded-t-xl border-t shadow-xl'
    : 'absolute top-2 right-2 bottom-2 z-10 flex flex-col'

export const sideBoxStyle = (narrow?: boolean) =>
  narrow ? { background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' } : undefined

export const NodeCardBox: Component<NodeCardBoxProps> = (props) => {
  const [own, card] = splitProps(props, ['narrow', 'expand'])
  const [tab, setTab] = createSignal<CardTab>(loadCardTab())
  const choose = (next: CardTab): void => {
    setTab(next)
    saveCardTab(next)
  }
  const [open, setOpen] = createSignal(!!own.expand || loadCardExpanded())
  const expand = (next: boolean): void => {
    setOpen(next)
    saveCardExpanded(next)
  }
  const wide = () => open() && hasReviewTabs(props.node)
  const box = (): string => {
    // A held card fills its pane whatever its kind: an issue has no review tabs but must not sit as a side box there.
    if (!wide() && !own.expand) return sideBoxClass(own.narrow)
    return own.narrow
      ? 'absolute inset-0 z-20 flex flex-col overflow-hidden border-t'
      : 'absolute inset-0 z-20 flex flex-col'
  }
  return (
    <div
      class={box()}
      style={sideBoxStyle(own.narrow)}
      // A wide card covers the canvas, so its keys must not move the selection or the view there. Escape still closes.
      onKeyDown={(e) => wide() && e.key !== 'Escape' && e.stopPropagation()}
      data-testid="forge-card-box"
    >
      <NodeCard
        {...card}
        sheet={own.narrow}
        tab={tab()}
        onTab={choose}
        expanded={wide()}
        onExpanded={own.expand ? undefined : expand}
      />
    </div>
  )
}

export default NodeCardBox
