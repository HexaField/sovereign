// One graph panel: its own window of the work graph, filters, canvas,
// tree panel and node card.

import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show, type Component } from 'solid-js'
import type { AgentOverlay, CanvasPosition, EpicStatus, ForgeFilters, ForgeView } from '@sovereign/core'
import ForgeCanvas, { type CanvasHandle } from './ForgeCanvas.js'
import FilterBar from './FilterBar.js'
import { NodeCardBox, sideBoxClass, sideBoxStyle } from './NodeCardBox.js'
import type { ThreadChoice } from './NodeCard.js'
import TreePanel, { type TreePanelProps } from './TreePanel.js'
import type { ForgeApi } from './api.js'
import { DIRECTION_VEC, keyDirection, walkEdge } from './edge-walk.js'
import { EPIC_STATUSES } from '@sovereign/core/forge'
import { EPIC_STATUS_COLORS, EPIC_STATUS_LABELS } from './style.js'
import {
  canvasMenuTarget,
  canvasTree,
  clearEpics,
  epicFocus,
  focusStream,
  panelShown,
  panelVisibility,
  pausedStreams,
  wantsArchived
} from './epics-model.js'
import KanbanBoard from './KanbanBoard.js'
import OutlineView from './OutlineView.js'
import { conceptButtonLabel, conceptFocus, conceptPages, intersectFocus, type Axis } from './concept-model.js'
import { kanbanCards, type PanelMode } from './kanban-model.js'
import { activeFilterCount, applyFilters, filterOptions, stableOptions, type FilterOptions } from './filters.js'
import { viewFilters } from './graphs.js'
import { computeLayout, rectsOverlap, streamOfCard, treeCardId, xToTime, type Rect } from './layout.js'
import CanvasKey from './CanvasKey.js'
import { canvasVisibility } from './focus.js'
import { mergePositions } from './positions.js'
import { computeRuler, MAX_GOALS } from './ruler.js'
import StreamCard from './StreamCard.js'
import MobileSheet from './MobileSheet.js'
import { panelStatusParts, type PanelControls } from './mobile.js'
import { treeButtonLabel } from './tree-model.js'
import { binDaysFor, COLLAPSE_SCALE } from './lod.js'
import { buildScene } from './scene.js'
import { visibleWorld, type Viewport } from './viewport.js'
import {
  NODE_CAP,
  applySearch,
  applyWindow,
  emptyWindow,
  initialRequest,
  nextRequest,
  trimToCap,
  unpinAll,
  widenRequest,
  type WindowRequest,
  type WindowState
} from './window-model.js'

export interface ForgePanelProps {
  membrane: string
  view: ForgeView
  api: ForgeApi
  overlays: () => Map<string, AgentOverlay>
  /** Bumps on 'forge.updated' for this membrane. */
  refresh: () => number
  threads: () => ThreadChoice[]
  onViewChange: (patch: Partial<Omit<ForgeView, 'id' | 'membrane'>>) => void
  onOpenThread: (id: string) => void
  /** Fill the remaining height instead of the view's own. */
  fill: boolean
  /** The work graph canvas, or the Kanban of its immediate items. */
  mode: PanelMode
  /** Select this node once it is loaded (a decision's source link); `seq` repeats a request for the same id. */
  focusRequest?: () => { id: string; seq: number } | null
  /** The phone layout: no header or filter row (the top bar's Filters and ⋯ take them), cards as bottom sheets. */
  narrow?: boolean
  /** Phone layout: hands the top bar this panel's filter count, sheet, tree and ⋯ items. */
  onMobileControls?: (c: PanelControls | null) => void
  /** Goals (default) or Concepts: which tree the Tree panel and the Outline use, and whether concept picks focus. */
  axis?: Axis
  /** Nodes an open decision names (their state word reads "Decision open"). */
  openDecisionNodes?: Set<string>
}

const SEARCH_MIN = 3

const ForgePanel: Component<ForgePanelProps> = (props) => {
  const [win, setWin] = createSignal<WindowState>(emptyWindow(props.membrane, Date.now()))
  const [layoutNow, setLayoutNow] = createSignal(Date.now())
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [searching, setSearching] = createSignal(false)
  const [menu, setMenu] = createSignal<{ id: string; x: number; y: number } | null>(null)
  const [lod, setLod] = createSignal<{ key: number; scale: number }>({ key: 0, scale: 1 })
  let canvas: CanvasHandle | undefined
  let root!: HTMLDivElement
  let area!: HTMLDivElement
  let searchInput: HTMLInputElement | undefined
  let lastFocusTime = Date.now()
  const inflight = new Set<string>()

  const load = async (req: WindowRequest): Promise<void> => {
    const key = `${req.side}:${req.since}:${req.until}`
    if (inflight.has(key)) return
    inflight.add(key)
    setLoading(true)
    try {
      const graph = await props.api.graph(props.membrane, req, props.view.id, { archived: wantsArchived(filters()) })
      batch(() => {
        if (req.side === 'initial') setLayoutNow(Date.now())
        setWin((s) => trimToCap(applyWindow(s, graph, req), NODE_CAP, lastFocusTime))
        setError(null)
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      inflight.delete(key)
      setLoading(inflight.size > 0)
    }
  }

  // Initial load, and a refetch of the live window on every forge.updated and
  // when the Archived epic chip turns on or off.
  createEffect(on([() => props.refresh(), () => wantsArchived(filters())], () => void load(initialRequest(Date.now()))))

  // ── Derived graph state ──────────────────────────────────────────
  const nodes = createMemo(() => [...win().nodes.values()])
  const nodesById = createMemo(() => win().nodes)
  const filters = createMemo(() => viewFilters(props.view))
  // A stream or goal focus dims the canvas and never reshapes its tree.
  const tree = createMemo(() => canvasTree({ ...filters(), workstreams: undefined }, win().workstreams))
  // Where the user put cards: the server's, with this panel's moves on top until a refetch brings them.
  const [positions, setPositions] = createSignal<CanvasPosition[]>([])
  createEffect(
    on(
      () => win().positions,
      (p) => setPositions(p ?? [])
    )
  )
  const layout = createMemo(() =>
    computeLayout({
      nodes: nodes(),
      edges: win().edges,
      workstreams: tree().streams,
      now: layoutNow(),
      since: win().since,
      related: filters().epicRelated === true,
      milestones: win().milestones,
      positions: positions()
    })
  )
  const filterCtx = createMemo(() => ({
    me: win().identity,
    overlays: props.overlays(),
    now: Date.now(),
    pausedStreams: pausedStreams(filters(), win().workstreams)
  }))
  const filtered = createMemo(() => applyFilters(nodes(), filters(), filterCtx()))
  const focus = createMemo(() => {
    const goals = epicFocus(filters(), win().workstreams, nodes(), layout().edges)
    // Concept picks only count in the Concepts axis (the Tree panel is where they are made).
    return props.axis === 'concepts'
      ? intersectFocus(goals, conceptFocus(filters(), win().concepts ?? [], nodes()))
      : goals
  })
  const visibility = createMemo(() => panelVisibility(filtered(), focus(), filters().dim))
  const kanban = createMemo(() =>
    props.mode === 'kanban'
      ? kanbanCards({
          nodesById: nodesById(),
          edges: win().edges,
          shown: panelShown(visibility()),
          overlays: props.overlays(),
          streams: win().workstreams
        })
      : null
  )
  const scene = createMemo(() => {
    if (!nodes().length || props.mode !== 'graph') return null
    const v = canvasVisibility(nodes(), filters(), filterCtx(), focus())
    return buildScene(layout(), nodesById(), v.visible, v.dimmed, lod().scale, tree().context)
  })
  const ruler = createMemo(() => {
    const s = scene()
    return s ? computeRuler(s) : undefined
  })

  // ── Cards the user places ─────────────────────────────────────────
  // Moves apply at once; the saves go out in one batch once the user pauses.
  const showError = (e: unknown): void => void setError(e instanceof Error ? e.message : String(e))
  const unsaved = new Map<string, CanvasPosition>()
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  const flushPositions = (): void => {
    clearTimeout(saveTimer)
    if (!unsaved.size) return
    const batch = [...unsaved.values()]
    unsaved.clear()
    props.api.savePositions(props.membrane, batch).catch(showError)
  }
  const moveCards = (moved: CanvasPosition[]): void => {
    setPositions((p) => mergePositions(p, moved))
    for (const m of moved) unsaved.set(m.id, m)
    clearTimeout(saveTimer)
    saveTimer = setTimeout(flushPositions, 400)
  }
  onCleanup(flushPositions)
  // The canvas's view, for Re-layout.
  let view: Rect | null = null
  /** Re-layout: forget the stored places of the cards in view and lay them out again. */
  const relayout = (): void => {
    const v = view
    if (!v) return
    flushPositions()
    const placed = layout().nodes
    const ids = positions()
      .map((p) => p.id)
      .filter((id) => {
        const p = placed.get(id)
        return p !== undefined && rectsOverlap(p, v)
      })
    if (!ids.length) return
    const gone = new Set(ids)
    setPositions((p) => p.filter((x) => !gone.has(x.id)))
    props.api.clearPositions(props.membrane, ids).catch(showError)
  }
  // Option order holds across loads and picks (stableOptions).
  let lastOptions: FilterOptions | undefined
  const options = createMemo(() => (lastOptions = stableOptions(lastOptions, filterOptions(nodes()), filters())))
  const highlight = createMemo(() => {
    const id = selected()
    return id ? new Set([id]) : undefined
  })

  // ── Viewport → progressive disclosure ────────────────────────────
  let viewTimer: ReturnType<typeof setTimeout> | undefined
  const onViewport = (vp: Viewport, width: number, height: number): void => {
    const key = vp.scale < COLLAPSE_SCALE ? binDaysFor(vp.scale) : 0
    if (key !== lod().key) setLod({ key, scale: vp.scale })
    const w = visibleWorld(vp, width, height)
    view = w
    const now = layoutNow()
    lastFocusTime = xToTime(Math.min(w.x + w.w / 2, 0), now)
    clearTimeout(viewTimer)
    viewTimer = setTimeout(() => {
      if (w.x >= 0) return // The past is off screen.
      const from = xToTime(w.x, now)
      const to = xToTime(Math.min(w.x + w.w, 0), now)
      const req = nextRequest(win(), from, to, Date.now())
      if (req) void load(req)
    }, 250)
  }
  onCleanup(() => clearTimeout(viewTimer))

  // ── History search: pin matches from the full history. ───────────
  let searchTimer: ReturnType<typeof setTimeout> | undefined
  let searchSeq = 0
  createEffect(
    on(
      () => filters().text?.trim() ?? '',
      (q, prev) => {
        clearTimeout(searchTimer)
        if (q.length < SEARCH_MIN) {
          if (prev && prev.length >= SEARCH_MIN) setWin((s) => unpinAll(s))
          setSearching(false)
          return
        }
        const seq = ++searchSeq
        searchTimer = setTimeout(async () => {
          setSearching(true)
          try {
            const res = await props.api.search(props.membrane, q)
            if (seq === searchSeq) setWin((s) => applySearch(s, res))
          } catch (e) {
            if (seq === searchSeq) setError(e instanceof Error ? e.message : String(e))
          } finally {
            if (seq === searchSeq) setSearching(false)
          }
        }, 400)
      },
      { defer: true }
    )
  )
  onCleanup(() => clearTimeout(searchTimer))

  const setFilters = (f: ForgeFilters): void => props.onViewChange({ filters: f })

  // A canvas click selects: a work item opens its node card, a goal-tree card (a plan's too) its stream card.
  const selectOnCanvas = (id: string | null): void => void setSelected(id)
  // A plan's stream card offers "Plan details": the plan's node card, until the selection changes.
  const [planDetails, setPlanDetails] = createSignal(false)
  createEffect(on(selected, () => setPlanDetails(false)))
  const selectedPlan = createMemo(() => {
    const plan = layout().tree.cards.get(selected() ?? '')?.plan
    return plan && nodesById().has(plan) ? plan : null
  })
  const selectedStream = createMemo(() => {
    const id = selected()
    return id && !planDetails() ? streamOfCard(id) : null
  })
  /** The node card's node: the selected item, or the plan behind a tree card. */
  const selectedNode = (): string | null => (planDetails() ? selectedPlan() : selected())
  /** A stream's canvas card: in the first region that draws it, else (not drawn) in the last region. */
  const cardIdOf = (streamId: string): string => {
    for (const [id, s] of layout().tree.cards) if (s.id === streamId) return id
    const regions = layout().regions
    return treeCardId(regions[regions.length - 1].id, streamId)
  }
  // The stream card's "Focus the graph": pick that node in the Tree panel, so the canvas shows its subtree with it as the root.
  const focusGraphOn = (streamId: string): void => {
    setSelected(null)
    setFilters(focusStream(props.view.filters, streamId))
  }

  // ── Right-click status menu: an epic's status, or pause / resume an item ──
  const menuTarget = createMemo(() => {
    const m = menu()
    return m ? canvasMenuTarget(m.id, win().workstreams, nodesById()) : null
  })
  const menuAction = async (fn: () => Promise<unknown>): Promise<void> => {
    setMenu(null)
    try {
      await fn()
      await load(initialRequest(Date.now()))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  const setStreamStatus = (id: string, status: EpicStatus) =>
    menuAction(() => props.api.setStreamStatus(props.membrane, id, status))
  const setPaused = (id: string, paused: boolean) => menuAction(() => props.api.setPaused(props.membrane, id, paused))

  // A branch drawn as its change selects the change. Only the user moves the camera: selecting never pans.
  const focusNode = (raw: string): void => void setSelected(layout().alias.get(raw) ?? raw)

  // A node asked for from outside (the Decisions view): selected as soon as the window holds it.
  const [pendingFocus, setPendingFocus] = createSignal<string | null>(null)
  createEffect(
    on(
      () => props.focusRequest?.(),
      (r) => r && setPendingFocus(r.id)
    )
  )
  createEffect(() => {
    const id = pendingFocus()
    if (!id || !nodesById().has(id)) return
    setPendingFocus(null)
    focusNode(id)
  })

  const onKeyDown = (e: KeyboardEvent): void => {
    const t = e.target as HTMLElement
    if (t.closest('input, textarea, select, [contenteditable="true"]')) return
    if (e.key === '/') {
      e.preventDefault()
      searchInput?.focus()
      return
    }
    if (e.key === 'f' || e.key === 'F') {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      e.preventDefault()
      if (props.mode === 'graph') canvas?.fit()
      return
    }
    if (e.key === 'Escape') {
      if (menu()) setMenu(null)
      else if (canvas?.clearSelection()) return
      else if (selected()) setSelected(null)
      else if (filters().workstreams?.length || filters().epicStatus?.length) setFilters(clearEpics(props.view.filters))
      else if (filters().text) setFilters({ ...props.view.filters, text: undefined })
      return
    }
    const dir = keyDirection(e.key)
    // The arrows nudge the picked cards (shift: further); with alt, or on a card that stays put, they walk the edges.
    const step = e.shiftKey ? 48 : 8
    if (
      dir &&
      !e.altKey &&
      props.mode === 'graph' &&
      canvas?.nudge(DIRECTION_VEC[dir][0] * step, DIRECTION_VEC[dir][1] * step)
    ) {
      e.preventDefault()
      return
    }
    const cur = selected()
    if (dir && cur) {
      e.preventDefault()
      const next = walkEdge(cur, dir, layout().edges, layout().nodes, (id) => visibility().visible.has(id))
      if (next) focusNode(next)
    }
  }

  const history = (): void => {
    const req = widenRequest(win())
    if (req) void load(req)
  }

  const createStream = async (name: string, parentId?: string): Promise<void> => {
    const s = await props.api.createStream(props.membrane, name, parentId)
    setWin((w) => ({ ...w, workstreams: [...w.workstreams.filter((x) => x.id !== s.id), s] }))
  }

  const sinceLabel = createMemo(() => new Date(win().since).toLocaleDateString())

  // ── Phone layout: the top bar's Filters sheet, Tree and ⋯ items ───────
  const [filtersOpen, setFiltersOpen] = createSignal(false)
  const [treeOpen, setTreeOpen] = createSignal(false)
  if (props.onMobileControls) {
    props.onMobileControls({
      filterCount: () => activeFilterCount(props.view.filters),
      openFilters: () => setFiltersOpen(true),
      status: () =>
        panelStatusParts({
          visible: visibility().visible.size,
          total: win().nodes.size,
          since: sinceLabel(),
          syncing: win().syncing,
          syncOff: win().syncOff,
          lastSyncAt: win().lastSyncAt,
          loading: loading()
        }),
      error: error,
      treeLabel: () =>
        props.axis === 'concepts'
          ? conceptButtonLabel(props.view.filters)
          : treeButtonLabel(props.view.filters, win().workstreams),
      openTree: () => setTreeOpen(true),
      history,
      historyDisabled: () => !!win().exhausted,
      fit: () => canvas?.fit(),
      canFit: () => props.mode === 'graph'
    })
    onCleanup(() => props.onMobileControls?.(null))
  }
  /** The goal tree: a header button on desktop, opened from ⋯ (full screen) on a phone. */
  const Tree: Component<{ controlled?: TreePanelProps['controlled'] }> = (p) => (
    <TreePanel
      membrane={props.membrane}
      streams={win().workstreams}
      nodes={nodes()}
      filters={props.view.filters}
      onChange={setFilters}
      api={props.api}
      onCreate={createStream}
      onChanged={() => void load(initialRequest(Date.now()))}
      onFocusNode={focusNode}
      onOpenThread={props.onOpenThread}
      controlled={p.controlled}
      axis={props.axis}
      concepts={win().concepts}
    />
  )

  return (
    <div
      ref={root}
      tabIndex={0}
      class="flex min-h-0 flex-col border-b outline-none"
      classList={{ 'flex-1': props.fill }}
      style={{ 'border-color': 'var(--c-border)', height: props.fill ? undefined : `${props.view.height ?? 460}px` }}
      onKeyDown={onKeyDown}
      data-testid="forge-panel"
      data-view={props.view.id}
    >
      <Show
        when={!props.narrow}
        fallback={
          <>
            <Tree controlled={{ open: treeOpen, setOpen: setTreeOpen }} />
            <Show when={filtersOpen()}>
              <MobileSheet title="Filters" tall onClose={() => setFiltersOpen(false)} testid="forge-filters-sheet">
                <FilterBar
                  layout="sheet"
                  filters={props.view.filters}
                  options={options()}
                  onChange={setFilters}
                  searchRef={(el) => (searchInput = el)}
                  searching={searching()}
                  hasIdentity={!!win().identity}
                />
              </MobileSheet>
            </Show>
          </>
        }
      >
        <div class="flex items-center gap-2 px-2 pt-1 text-xs" style={{ color: 'var(--c-text-muted)' }}>
          <span class="font-semibold" style={{ color: 'var(--c-text-heading, var(--c-text))' }}>
            {props.view.title}
          </span>
          <span data-testid="forge-count">
            {visibility().visible.size} / {win().nodes.size} nodes
          </span>
          <span>· history from {sinceLabel()}</span>
          <Show when={win().syncing}>
            <span style={{ color: 'var(--c-warning, #f59e0b)' }}>· first sync running…</span>
          </Show>
          <Show when={win().syncOff}>
            <span data-testid="forge-sync-off">· GitHub sync off (forge.enabled)</span>
          </Show>
          <Show when={win().lastSyncAt}>
            <span>· synced {new Date(win().lastSyncAt!).toLocaleTimeString()}</span>
          </Show>
          <Show when={loading()}>
            <span data-testid="forge-loading">· loading…</span>
          </Show>
          <Show when={error()}>
            <span style={{ color: 'var(--c-error, #ef4444)' }} data-testid="forge-error">
              · {error()}
            </span>
          </Show>
          <span class="flex-1" />
          <Tree />
          <button
            class="rounded border px-2 py-0.5 disabled:opacity-40"
            style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
            onClick={history}
            disabled={win().exhausted}
            title="Load three more weeks of history"
            data-testid="forge-history"
          >
            ← History
          </button>
          <Show when={props.mode === 'graph'}>
            <Show when={ruler()}>
              {(r) => (
                <span class="flex items-center gap-1.5 tabular-nums" data-testid="forge-ruler">
                  <span
                    style={{ color: r().goals > MAX_GOALS ? 'var(--c-error, #ef4444)' : undefined }}
                    title={`Goals in focus (more than ${MAX_GOALS} scatters the work)`}
                    data-testid="forge-ruler-goals"
                  >
                    {r().goals} goals
                  </span>
                  <Show when={r().late.size}>
                    <span style={{ color: 'var(--c-error, #ef4444)' }} data-testid="forge-ruler-late">
                      · {r().late.size} before a prerequisite
                    </span>
                  </Show>
                  <Show when={r().outside}>
                    <span style={{ color: 'var(--c-warning, #f59e0b)' }} data-testid="forge-ruler-outside">
                      · {r().outside} outside its milestone
                    </span>
                  </Show>
                </span>
              )}
            </Show>
            <CanvasKey />
            <button
              class="rounded border px-2 py-0.5"
              style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
              onClick={relayout}
              title="Forget where you put the cards in view and lay them out again"
              data-testid="forge-relayout"
            >
              Re-layout
            </button>
            <button
              class="rounded border px-2 py-0.5"
              style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
              onClick={() => canvas?.fit()}
              title="Fit (F)"
            >
              Fit
            </button>
          </Show>
        </div>
        <FilterBar
          filters={props.view.filters}
          options={options()}
          onChange={setFilters}
          searchRef={(el) => (searchInput = el)}
          searching={searching()}
          hasIdentity={!!win().identity}
        />
      </Show>
      <div class="flex min-h-0 flex-1">
        <div
          ref={area}
          class="relative min-w-0 flex-1"
          onPointerDown={() => {
            setMenu(null)
            root.focus({ preventScroll: true })
          }}
        >
          <Show
            when={kanban()}
            fallback={
              <ForgeCanvas
                membrane={() => props.membrane}
                scene={scene}
                marks={ruler}
                onMove={moveCards}
                overlays={props.overlays}
                selectedId={selected}
                highlight={highlight}
                onSelect={selectOnCanvas}
                onMenu={(id, x, y) => setMenu({ id, x, y })}
                onViewport={onViewport}
                ref={(h) => (canvas = h)}
              />
            }
          >
            {(columns) => (
              <KanbanBoard
                columns={columns()}
                overlays={props.overlays}
                selectedId={selected}
                onSelect={setSelected}
                milestones={win().milestones}
              />
            )}
          </Show>
          <Show when={props.mode === 'outline'}>
            <OutlineView
              axis={props.axis ?? 'goals'}
              scope={props.view.title}
              selectedId={selected}
              onSelect={focusNode}
              input={() => ({
                nodes: nodes(),
                shown: panelShown(visibility()),
                edges: win().edges,
                streams: tree().streams,
                pages: conceptPages(win().concepts ?? []),
                milestones: win().milestones,
                positions: win().positions,
                decisionOpen: props.openDecisionNodes
              })}
            />
          </Show>
          <Show when={!nodes().length && !loading()}>
            <div
              class="pointer-events-none absolute inset-0 flex items-center justify-center text-sm"
              style={{ color: 'var(--c-text-muted)' }}
            >
              {error()
                ? 'Could not load the work graph.'
                : win().syncing
                  ? 'First sync running…'
                  : 'Nothing in this window.'}
            </div>
          </Show>
          <Show when={menu() && menuTarget()}>
            {(t) => (
              <div
                class="absolute z-20 min-w-[160px] rounded border py-1 text-xs shadow-xl"
                style={{
                  left: `${menu()!.x}px`,
                  top: `${menu()!.y}px`,
                  // Open toward the room there is: left of the pointer near the right edge, above it near the bottom
                  transform: `translate(${menu()!.x > area.clientWidth - 280 ? '-100%' : '0'}, ${menu()!.y > area.clientHeight - 180 ? '-100%' : '0'})`,
                  background: 'var(--c-bg-raised)',
                  'border-color': 'var(--c-border)',
                  color: 'var(--c-text)'
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onContextMenu={(e) => e.preventDefault()}
                data-testid="forge-canvas-menu"
              >
                <div class="max-w-[260px] truncate px-3 pb-1 font-semibold" style={{ color: 'var(--c-text-muted)' }}>
                  {(() => {
                    const v = t()
                    return v.kind === 'stream' ? v.stream.name : v.node.title
                  })()}
                </div>
                {(() => {
                  const v = t()
                  if (v.kind === 'item')
                    return (
                      <button
                        class="block w-full px-3 py-1 text-left hover:bg-[var(--c-hover-bg)]"
                        onClick={() => void setPaused(v.node.id, !v.node.paused)}
                        data-testid="forge-menu-pause"
                      >
                        {v.node.paused ? 'Resume' : 'Pause (hide by default)'}
                      </button>
                    )
                  const s = v.stream
                  return (
                    <For each={EPIC_STATUSES}>
                      {(status) => (
                        <button
                          class="flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-[var(--c-hover-bg)]"
                          onClick={() => (status === s.status ? setMenu(null) : void setStreamStatus(s.id, status))}
                          data-testid={`forge-menu-status-${status}`}
                        >
                          <span class="h-2 w-2 rounded-full" style={{ background: EPIC_STATUS_COLORS[status].fg }} />
                          {EPIC_STATUS_LABELS[status]}
                          <Show when={status === s.status}>
                            <span class="ml-auto">✓</span>
                          </Show>
                        </button>
                      )}
                    </For>
                  )
                })()}
              </div>
            )}
          </Show>
          <Show when={selectedStream()} keyed>
            {(streamId) => (
              <div class={sideBoxClass(props.narrow)} style={sideBoxStyle(props.narrow)} data-testid="forge-card-box">
                <StreamCard
                  sheet={props.narrow}
                  streamId={streamId}
                  streams={win().workstreams}
                  nodes={nodes()}
                  membrane={props.membrane}
                  api={props.api}
                  milestones={win().milestones}
                  onOpen={(id, kind) => focusNode(kind === 'stream' ? cardIdOf(id) : id)}
                  onPlanDetails={selectedPlan() ? () => setPlanDetails(true) : undefined}
                  onFocusGraph={focusGraphOn}
                  focused={filters().workstreams?.length === 1 && filters().workstreams![0] === streamId}
                  onClose={() => setSelected(null)}
                  onChanged={() => void load(initialRequest(Date.now()))}
                />
              </div>
            )}
          </Show>
          {/* Keyed on the id, not the node: a refetch replaces the node object and must not reset the card. */}
          <Show when={!selectedStream() && selectedNode()} keyed>
            {(id) => (
              <Show when={nodesById().get(id)}>
                {(node) => (
                  <NodeCardBox
                    narrow={props.narrow}
                    node={node()}
                    nodesById={nodesById()}
                    edges={win().edges}
                    streams={win().workstreams}
                    overlay={props.overlays().get(id)}
                    membrane={props.membrane}
                    api={props.api}
                    threads={props.threads}
                    milestones={win().milestones}
                    concepts={win().concepts}
                    onFocus={focusNode}
                    onClose={() => setSelected(null)}
                    onOpenThread={props.onOpenThread}
                    onChanged={() => void load(initialRequest(Date.now()))}
                  />
                )}
              </Show>
            )}
          </Show>
        </div>
      </div>
    </div>
  )
}

export default ForgePanel
