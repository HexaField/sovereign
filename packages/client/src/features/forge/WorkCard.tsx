// The full Forge card of a Work view item (work/WorkView.tsx), in the view's detail pane: the Forge's own
// NodeCardBox (Overview, Review, Graph diff, links, status, task section), expanded to the pane. On a desktop the card
// has a header row: the item, its Move and Release, and a close back to the commit graph. On a phone the view's
// phone header carries the item's title and its Move and Release (ItemActions), so the card draws no row of its own.
//
// What it reads: the node (GET /api/forge/node, any age, with its structure) and the membrane's window
// (GET /api/forge, the read the Forge view makes) for the edges, epics, milestones and concepts the card's
// linked, task and plan sections draw, plus the agent overlay. The window's copy of the node is preferred,
// since it carries the rethink notes; a node outside the window still opens, from the node read. An item no sync
// holds yet has no node: the card says so, and its Move and Release still work.

import { createMemo, createSignal, For, onMount, Show, type Component } from 'solid-js'
import type { AgentOverlay, ForgeGraph, WorkNode } from '@sovereign/core'
import { createForgeApi, ForgeApiError, type ForgeApi } from './api.js'
import NodeCardBox from './NodeCardBox.js'
import type { ThreadChoice } from './NodeCard.js'
import { initialRequest } from './window-model.js'
import { itemsApi, type ItemsApi, type WorkItem } from '../work/api.js'
import { isDone } from '../work/work-model.js'

export type WorkThread = ThreadChoice & { presence?: string }

const field =
  'border: 1px solid var(--c-border); background: var(--c-bg); color: var(--c-text); border-radius: 4px; font-size: 12px;'

export const NOT_IN_FORGE = 'This item is not in the Forge yet.'

/**
 * An item's Move and Release, in the card's header row or the phone's. Each calls the items route, shows a refusal
 * next to the controls, and calls `onChanged` once the item has left the thread. A finished item has neither.
 */
export const ItemActions: Component<{
  threadId: string
  repo: string
  item: WorkItem
  /** Every thread of every workspace; Move offers the open ones other than this one */
  threads: () => WorkThread[]
  /** One line in a phone's header row: a narrower select */
  compact?: boolean
  items?: ItemsApi
  onChanged: () => void
}> = (props) => {
  const items = props.items ?? itemsApi
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal('')
  const targets = () =>
    props.threads().filter((t) => t.id !== props.threadId && t.presence !== 'internal' && !t.archived)
  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true)
    setFailure('')
    try {
      await action()
      props.onChanged()
    } catch (err) {
      setFailure((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Show when={!isDone(props.item)}>
      <div class="flex shrink-0 items-center gap-2" data-testid="work-item-actions">
        <Show when={failure()}>
          <span
            role="alert"
            class="truncate text-xs"
            classList={{ 'max-w-24': props.compact, 'max-w-48': !props.compact }}
            style={{ color: 'var(--c-danger, #f85149)' }}
            title={failure()}
          >
            {failure()}
          </span>
        </Show>
        <select
          aria-label={`Move ${props.repo}#${props.item.number} to another thread`}
          disabled={busy() || targets().length === 0}
          value=""
          onChange={(e) => {
            const to = e.currentTarget.value
            e.currentTarget.value = ''
            if (to) void run(() => items.move(props.threadId, props.item.taskId, to))
          }}
          style={`${field} max-width: ${props.compact ? 96 : 180}px; min-height: 28px;`}
        >
          <option value="">{props.compact ? 'Move…' : 'Move to thread…'}</option>
          <For each={targets()}>{(t) => <option value={t.id}>{t.label || t.id}</option>}</For>
        </select>
        <button
          type="button"
          disabled={busy()}
          onClick={() => void run(() => items.release(props.threadId, props.item.taskId))}
          title="Stop owning this item and end its watches"
          class="min-h-7 cursor-pointer rounded border px-2 text-xs"
          style={{ 'border-color': 'var(--c-border)', background: 'none', color: 'var(--c-text-muted)' }}
        >
          Release
        </button>
      </div>
    </Show>
  )
}

export interface WorkCardProps {
  threadId: string
  /** The item's repo, `owner/name` */
  repo: string
  /** The item, with its `nodeId` and `membrane`; a reload passes a fresh copy of it */
  item: WorkItem
  threads: () => WorkThread[]
  /** The phone's layout: NodeCardBox `narrow`, and no header row (the phone header carries it) */
  narrow: boolean
  /** The default is the app's Forge routes. */
  api?: ForgeApi
  /** The default is the app's items routes. */
  items?: ItemsApi
  /** Back to the commit graph: the card's ✕ and its own close. */
  onClose: () => void
  /** Moved or released: the view reads the list again. */
  onChanged: () => void
  onOpenThread: (id: string) => void
}

const WorkCard: Component<WorkCardProps> = (props) => {
  const api = props.api ?? createForgeApi()
  // Read once: the view mounts a new card for another item
  const membrane = props.item.membrane
  const [focus, setFocus] = createSignal(props.item.nodeId)
  const [node, setNode] = createSignal<WorkNode | null>(null)
  const [win, setWin] = createSignal<ForgeGraph | null>(null)
  const [overlays, setOverlays] = createSignal<AgentOverlay[]>([])
  const [error, setError] = createSignal<string | null>(membrane && props.item.nodeId ? null : NOT_IN_FORGE)

  const load = async (): Promise<void> => {
    const id = focus()
    if (!id || !membrane) return
    const [one, graph, over] = await Promise.allSettled([
      api.node(membrane, id),
      api.graph(membrane, initialRequest(Date.now())),
      api.overlay(membrane)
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
      setError(e instanceof ForgeApiError && e.status === 404 ? NOT_IN_FORGE : String(e?.message ?? e))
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

  onMount(() => void load())

  return (
    <div class="flex min-h-0 flex-1 flex-col" style={{ color: 'var(--c-text)' }} data-testid="work-card">
      <Show when={!props.narrow}>
        <div
          class="flex h-10 shrink-0 items-center gap-2 border-b pr-1 pl-3"
          style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
          data-testid="work-card-header"
        >
          <span
            class="min-w-0 flex-1 truncate text-xs"
            title={`${props.repo}#${props.item.number} ${props.item.title}`}
            data-testid="work-card-label"
          >
            <span style={{ color: 'var(--c-text-muted)' }}>
              {props.repo.split('/').pop()}#{props.item.number}
            </span>{' '}
            {props.item.title}
          </span>
          <ItemActions
            threadId={props.threadId}
            repo={props.repo}
            item={props.item}
            threads={props.threads}
            items={props.items}
            onChanged={props.onChanged}
          />
          <button
            type="button"
            class="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded border-none bg-transparent text-sm"
            style={{ color: 'var(--c-text-muted)' }}
            onClick={() => props.onClose()}
            title="Close the card: back to the commit graph"
            aria-label="Close the card"
            data-testid="work-card-close"
          >
            ✕
          </button>
        </div>
      </Show>
      <div class="relative min-h-0 flex-1" style={{ background: 'var(--c-bg-raised)' }}>
        <Show when={error()}>
          <div role="alert" class="p-4 text-sm" style={{ color: 'var(--c-text-muted)' }} data-testid="work-card-error">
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
                  membrane={membrane!}
                  api={api}
                  threads={props.threads}
                  milestones={win()?.milestones}
                  concepts={win()?.concepts}
                  onFocus={focusOn}
                  onOpenThread={props.onOpenThread}
                  onChanged={() => void load()}
                />
              )}
            </Show>
          )}
        </Show>
      </div>
    </div>
  )
}

export default WorkCard
