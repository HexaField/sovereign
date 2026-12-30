// A Work tab item's full Forge card, in the workspace: the workspace's MainContentArea draws it in the Files or
// Review view's place while `workCard` (work-card.ts) holds it, the way a draft being edited takes the file view's
// place. It is the Forge's own NodeCardBox (Overview, Review, Graph diff, links, status, task section), expanded to
// the whole area. Its header row is the views' row: Back (to the Work tab), the item, Move and Release, and the
// view picker (the right end on a desktop, the left on a phone, as the other views have it); choosing a view closes
// the card.
//
// What it reads: the node (GET /api/forge/node, any age, with its structure) and the membrane's window
// (GET /api/forge, the read the Forge view makes) for the edges, epics, milestones and concepts the card's
// linked, task and plan sections draw, plus the agent overlay. The window's copy of the node is preferred,
// since it carries the rethink notes; a node outside the window still opens, from the node read.

import { createMemo, createSignal, onMount, Show, type Component } from 'solid-js'
import type { AgentOverlay, ForgeGraph, WorkNode } from '@sovereign/core'
import { createForgeApi, ForgeApiError, type ForgeApi } from './api.js'
import NodeCardBox from './NodeCardBox.js'
import type { ThreadChoice } from './NodeCard.js'
import { initialRequest } from './window-model.js'
import { itemsApi, type ItemsApi } from './work-api.js'
import { isDone, type WorkItem } from './work-model.js'
import { ItemActions } from './WorkView.js'
import { ViewPicker } from '../workspace/ViewPicker.js'
import type { WorkspaceView } from '../workspace/store.js'

export interface WorkCardProps {
  threadId: string
  /** The item, with its `nodeId` and `membrane`. */
  item: WorkItem
  /** Every thread: the card's assign picker, and (open ones, not this) Move's targets. */
  threads: () => Array<ThreadChoice & { presence?: string }>
  /** The phone's card layout (NodeCardBox `narrow`). */
  narrow: boolean
  /** A desktop layout: the view picker ends the row instead of starting it. */
  desktop: boolean
  /** The default is the app's Forge routes. */
  api?: ForgeApi
  /** The default is the app's items routes. */
  items?: ItemsApi
  /** Back to the Work tab. */
  onBack: () => void
  /** The card's own close. */
  onClose: () => void
  /** A view chosen in the picker: the card closes and that view shows. */
  onSelectView: (view: WorkspaceView) => void
  onOpenThread: (id: string) => void
}

const WorkCard: Component<WorkCardProps> = (props) => {
  const api = props.api ?? createForgeApi()
  const items = props.items ?? itemsApi
  const membrane = () => props.item.membrane!
  const [focus, setFocus] = createSignal(props.item.nodeId!)
  const [node, setNode] = createSignal<WorkNode | null>(null)
  const [win, setWin] = createSignal<ForgeGraph | null>(null)
  const [overlays, setOverlays] = createSignal<AgentOverlay[]>([])
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal('')

  const load = async (): Promise<void> => {
    const id = focus()
    const [one, graph, over] = await Promise.allSettled([
      api.node(membrane(), id),
      api.graph(membrane(), initialRequest(Date.now())),
      api.overlay(membrane())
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

  const moveTargets = () =>
    props.threads().filter((t) => t.id !== props.threadId && t.presence !== 'internal' && !t.archived)
  /** Moved or released, the item has left the thread, and its card closes. */
  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true)
    setFailure('')
    try {
      await action()
      props.onClose()
    } catch (err) {
      setFailure((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  onMount(() => void load())

  const picker = () => <ViewPicker align={props.desktop ? 'right' : 'left'} onSelect={props.onSelectView} />

  return (
    <div class="flex min-h-0 flex-1 flex-col" style={{ color: 'var(--c-text)' }} data-testid="work-card">
      <div
        class="flex h-10 shrink-0 items-center gap-2 border-b"
        style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
        data-testid="work-card-header"
      >
        <Show when={!props.desktop}>{picker()}</Show>
        <button
          type="button"
          class="flex h-full shrink-0 cursor-pointer items-center gap-1 border-none bg-transparent px-2 text-sm"
          classList={{ 'pl-3': props.desktop }}
          style={{ color: 'var(--c-accent)' }}
          onClick={() => props.onBack()}
          title="Back to the thread's work"
          aria-label="Back to work"
          data-testid="work-card-back"
        >
          {props.desktop ? '← Work' : '‹'}
        </button>
        <span
          class="min-w-0 flex-1 truncate text-xs"
          style={{ color: 'var(--c-text-muted)' }}
          title={`${props.item.repo}#${props.item.number} ${props.item.title}`}
          data-testid="work-card-label"
        >
          {props.item.repo.split('/').pop()}#{props.item.number}
        </span>
        <Show when={failure()}>
          <span role="alert" class="max-w-48 truncate text-xs" style={{ color: 'var(--c-danger, #f85149)' }}>
            {failure()}
          </span>
        </Show>
        <Show when={!isDone(props.item)}>
          <ItemActions
            item={props.item}
            moveTargets={moveTargets()}
            busy={busy()}
            compact={!props.desktop}
            onMove={(to) => void run(() => items.move(props.threadId, props.item.taskId, to))}
            onRelease={() => void run(() => items.release(props.threadId, props.item.taskId))}
          />
        </Show>
        <Show when={props.desktop} fallback={<span class="w-1 shrink-0" />}>
          {picker()}
        </Show>
      </div>
      <div class="relative min-h-0 flex-1" style={{ background: 'var(--c-bg-raised)' }}>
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
                  membrane={membrane()}
                  api={api}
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
  )
}

export default WorkCard
