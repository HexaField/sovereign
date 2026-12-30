// A Work tab item's full Forge card: the Forge's own NodeCardBox (Overview, Review, Graph diff, links, status,
// task section), over the main area on desktop and full screen on a phone. Back, the card's close and Escape
// return to the Work list, which stays mounted under it, so its sort and scroll are kept.
//
// What it reads: the node (GET /api/forge/node, any age, with its structure) and the membrane's window
// (GET /api/forge, the read the Forge view makes) for the edges, epics, milestones and concepts the card's
// linked, task and plan sections draw, plus the agent overlay. The window's copy of the node is preferred,
// since it carries the rethink notes; a node outside the window still opens, from the node read.

import { createMemo, createSignal, onCleanup, onMount, Show, type Component, type JSX } from 'solid-js'
import { Portal } from 'solid-js/web'
import type { AgentOverlay, ForgeGraph, WorkNode } from '@sovereign/core'
import { ForgeApiError, type ForgeApi } from './api.js'
import NodeCardBox from './NodeCardBox.js'
import type { ThreadChoice } from './NodeCard.js'
import { initialRequest } from './window-model.js'

export interface WorkCardProps {
  nodeId: string
  membrane: string
  api: ForgeApi
  threads: () => ThreadChoice[]
  narrow: boolean
  /** What the top bar names, e.g. `widget#12`. */
  label: string
  /** The item's Move and Release, kept from the row. */
  actions?: JSX.Element
  onClose: () => void
  onOpenThread: (id: string) => void
}

const WorkCard: Component<WorkCardProps> = (props) => {
  const [focus, setFocus] = createSignal(props.nodeId)
  const [node, setNode] = createSignal<WorkNode | null>(null)
  const [win, setWin] = createSignal<ForgeGraph | null>(null)
  const [overlays, setOverlays] = createSignal<AgentOverlay[]>([])
  const [error, setError] = createSignal<string | null>(null)

  const load = async (): Promise<void> => {
    const id = focus()
    const [one, graph, over] = await Promise.allSettled([
      props.api.node(props.membrane, id),
      props.api.graph(props.membrane, initialRequest(Date.now())),
      props.api.overlay(props.membrane)
    ])
    if (id !== focus()) return
    const windowed = graph.status === 'fulfilled' ? graph.value : null
    if (windowed) setWin(windowed)
    if (over.status === 'fulfilled') setOverlays(over.value)
    const found = windowed?.nodes.find((n) => n.id === id) ?? (one.status === 'fulfilled' ? one.value.node : null)
    if (found) {
      setNode(found)
      setError(null)
    } else if (one.status === 'rejected') {
      const e = one.reason
      setError(
        e instanceof ForgeApiError && e.status === 404 ? 'This item is not in the Forge yet.' : String(e?.message ?? e)
      )
    }
  }
  /** A linked node opens in the same card, as on the Forge canvas. */
  const focusOn = (id: string): void => {
    if (id === focus()) return
    setNode(null)
    setError(null)
    setFocus(id)
    void load()
  }

  const nodesById = createMemo(() => {
    const map = new Map((win()?.nodes ?? []).map((n) => [n.id, n]))
    const n = node()
    if (n && !map.has(n.id)) map.set(n.id, n)
    return map
  })

  onMount(() => {
    void load()
    // Window capture runs before the panel's own Escape (MobileSheet listens on the document), so only the card closes.
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      props.onClose()
    }
    window.addEventListener('keydown', onKey, true)
    onCleanup(() => window.removeEventListener('keydown', onKey, true))
  })

  return (
    <Portal>
      <div
        class="fixed inset-0 z-[130] flex justify-end"
        style={{ background: props.narrow ? 'var(--c-bg-raised)' : 'rgba(0,0,0,0.45)' }}
        onClick={(e) => {
          if (e.target === e.currentTarget) props.onClose()
        }}
        data-testid="work-card"
      >
        <div
          class="flex h-full flex-col shadow-xl"
          classList={{ 'w-full': props.narrow, 'w-[min(1200px,calc(100vw-48px))] border-l': !props.narrow }}
          style={{
            background: 'var(--c-bg-raised)',
            'border-color': 'var(--c-border)',
            color: 'var(--c-text)',
            'padding-bottom': props.narrow ? 'env(safe-area-inset-bottom)' : undefined
          }}
        >
          <div
            class="flex flex-wrap items-center gap-2 border-b px-3 py-1.5"
            style={{ 'border-color': 'var(--c-border)' }}
          >
            <button
              type="button"
              class="flex min-h-9 cursor-pointer items-center gap-1 rounded border-none bg-transparent px-1 text-sm"
              style={{ color: 'var(--c-accent)' }}
              onClick={() => props.onClose()}
              title="Back to work (Esc)"
              data-testid="work-card-back"
            >
              ← Back to work
            </button>
            <span class="min-w-0 flex-1 truncate text-xs" style={{ color: 'var(--c-text-muted)' }}>
              {props.label}
            </span>
            {props.actions}
          </div>
          <div class="relative min-h-0 flex-1">
            <Show when={error()}>
              <div role="alert" class="p-4 text-sm" style={{ color: 'var(--c-text-muted)' }}>
                {error()}
              </div>
            </Show>
            <Show when={!node() && !error()}>
              <div class="p-4 text-sm" style={{ color: 'var(--c-text-muted)' }}>
                Loading…
              </div>
            </Show>
            {/* Keyed on the id, as in the Forge: a reload replaces the node object and must not reset the card. */}
            <Show when={node() ? focus() : null} keyed>
              {(id) => (
                <Show when={node()?.id === id ? node() : null}>
                  {(n) => (
                    <NodeCardBox
                      narrow={props.narrow}
                      expand
                      node={n()}
                      nodesById={nodesById()}
                      edges={win()?.edges ?? []}
                      streams={win()?.workstreams ?? []}
                      overlay={overlays().find((o) => o.nodeId === id)}
                      membrane={props.membrane}
                      api={props.api}
                      threads={props.threads}
                      milestones={win()?.milestones}
                      concepts={win()?.concepts}
                      onFocus={focusOn}
                      onClose={() => props.onClose()}
                      onOpenThread={props.onOpenThread}
                      onChanged={() => void load()}
                    />
                  )}
                </Show>
              )}
            </Show>
          </div>
        </div>
      </div>
    </Portal>
  )
}

export default WorkCard
