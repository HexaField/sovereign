// @vitest-environment jsdom
// The Kanban board in a DOM (Solid's browser build): the status tip on hover.

import { afterEach, describe, expect, it } from 'vitest'
import { render } from 'solid-js/web'
import type { WorkNode } from '@sovereign/core'
import KanbanBoard from './KanbanBoard.js'
import { KANBAN_COLUMNS, type KanbanCard, type KanbanColumn } from './kanban-model.js'
import { change } from './test-fixtures.js'

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})

const REPO = 'acme-labs/widget'

function mount(cards: KanbanCard[]): HTMLElement {
  const columns = new Map<KanbanColumn, KanbanCard[]>(KANBAN_COLUMNS.map((c) => [c.id, []]))
  for (const c of cards) columns.get(c.column)!.push(c)
  const root = document.body.appendChild(document.createElement('div'))
  dispose = render(
    () => <KanbanBoard columns={columns} overlays={() => new Map()} selectedId={() => null} onSelect={() => {}} />,
    root
  )
  return root
}

const card = (node: WorkNode, stack: WorkNode[] = []): KanbanCard => ({
  node,
  column: 'in-review',
  stack: stack.map((n, i) => ({ node: n, position: i + 1, ref: `#${n.number}`, pairs: [] })),
  pairs: [],
  closes: []
})

/** A pointer move (jsdom has no PointerEvent) at the client point (x, y). */
const move = (el: Element, pointerType: string, x = 100, y = 50): void => {
  const e = new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: y })
  Object.defineProperty(e, 'pointerType', { value: pointerType })
  el.dispatchEvent(e)
}
const tip = () => document.querySelector<HTMLElement>('[data-testid="forge-status-tip"]')
const el = (selector: string) => document.querySelector(selector)!

describe('Kanban status tip', () => {
  it("shows the hovered card's status next to the mouse, and nothing for a card without one", () => {
    const busy = change(REPO, 1, { status: 'CI fix pushed; waiting for the rerun' })
    const quiet = change(REPO, 2)
    mount([card(busy), card(quiet)])

    move(el(`[data-node="${busy.id}"]`), 'mouse', 100, 50)
    expect(tip()!.textContent).toBe('CI fix pushed; waiting for the rerun')
    expect(tip()!.style.left).toBe('114px')
    expect(tip()!.style.top).toBe('64px')
    // The browser's own tooltip would cover the tip.
    expect(el(`[data-node="${busy.id}"]`).getAttribute('title')).toBeNull()

    move(el(`[data-node="${quiet.id}"]`), 'mouse')
    expect(tip()).toBeNull()
  })

  it("shows a stack row's own status, ignores touch, and hides when the mouse leaves", () => {
    const bottom = change(REPO, 1, { status: 'Bottom: ready to merge' })
    const top = change(REPO, 2, { status: 'Top: waiting on the bottom' })
    const root = mount([card(bottom, [bottom, top])])

    move(el(`[data-testid="forge-kanban-stack-row"][data-node="${top.id}"] button`), 'mouse')
    expect(tip()!.textContent).toBe('Top: waiting on the bottom')

    move(el(`[data-node="${bottom.id}"]`), 'touch')
    expect(tip()).toBeNull()

    move(el(`[data-node="${bottom.id}"]`), 'mouse')
    expect(tip()).not.toBeNull()
    root.querySelector('[data-testid="forge-kanban"]')!.dispatchEvent(new MouseEvent('pointerleave'))
    expect(tip()).toBeNull()
  })
})
