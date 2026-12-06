// Where a node's card sits: a side box on the canvas (a bottom sheet on a
// phone). A change card's Review and Graph diff tabs widen the box over the
// whole panel area. The chosen tab is remembered for the next card.

import { createSignal, splitProps, type Component } from 'solid-js'
import NodeCard, { type NodeCardProps } from './NodeCard.js'
import { isWideTab, loadCardTab, saveCardTab, shownTab, type CardTab } from './review/review-model.js'

export interface NodeCardBoxProps extends Omit<NodeCardProps, 'tab' | 'onTab' | 'sheet'> {
  /** Phone layout: a bottom sheet */
  narrow?: boolean
}

/** Where a node or stream card opens: a side box on desktop, a bottom sheet on a phone. */
export const sideBoxClass = (narrow?: boolean): string =>
  narrow
    ? 'absolute inset-x-0 top-[18%] bottom-0 z-20 flex flex-col overflow-hidden rounded-t-xl border-t shadow-xl'
    : 'absolute top-2 right-2 bottom-2 z-10 flex flex-col'

export const sideBoxStyle = (narrow?: boolean) =>
  narrow ? { background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' } : undefined

export const NodeCardBox: Component<NodeCardBoxProps> = (props) => {
  const [own, card] = splitProps(props, ['narrow'])
  const [tab, setTab] = createSignal<CardTab>(loadCardTab())
  const choose = (next: CardTab): void => {
    setTab(next)
    saveCardTab(next)
  }
  const wide = () => isWideTab(shownTab(props.node, tab()))
  const box = (): string => (wide() && !own.narrow ? 'absolute inset-0 z-20 flex flex-col' : sideBoxClass(own.narrow))
  return (
    <div
      class={box()}
      style={sideBoxStyle(own.narrow)}
      // A wide card covers the canvas, so its keys must not move the selection or the view there. Escape still closes.
      onKeyDown={(e) => wide() && e.key !== 'Escape' && e.stopPropagation()}
      data-testid="forge-card-box"
    >
      <NodeCard {...card} sheet={own.narrow} tab={tab()} onTab={choose} />
    </div>
  )
}

export default NodeCardBox
