// The status tip: the hovered item's status line (WorkNode.status, which the
// agent working on it writes), drawn next to the mouse. The Kanban board and
// the canvas show it on hover.

import { Show, type Component } from 'solid-js'
import { Portal } from 'solid-js/web'

export interface StatusTipAt {
  text: string
  /** The mouse, in client coordinates. */
  x: number
  y: number
}

const WIDTH = 320
const GAP = 14

const StatusTip: Component<{ tip: StatusTipAt | null }> = (props) => (
  <Show when={props.tip}>
    {(t) => (
      <Portal>
        <div
          class="pointer-events-none fixed z-50 rounded border px-2 py-1 text-xs shadow-lg"
          style={{
            top: `${t().y + GAP}px`,
            // Near the right edge of the window, the tip ends at the mouse's left.
            ...(t().x + GAP + WIDTH > window.innerWidth
              ? { right: `${window.innerWidth - t().x + GAP}px` }
              : { left: `${t().x + GAP}px` }),
            'max-width': `${WIDTH}px`,
            background: 'var(--c-bg-raised, var(--c-bg))',
            'border-color': 'var(--c-border)',
            color: 'var(--c-text)'
          }}
          data-testid="forge-status-tip"
        >
          {t().text}
        </div>
      </Portal>
    )}
  </Show>
)

export default StatusTip
