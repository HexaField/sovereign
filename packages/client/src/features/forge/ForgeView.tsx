// Forge — the Hex menu's work graph. One membrane at a time; its
// saved graphs stack as panels (or one shows solo). Each panel loads its own
// window; overlays and live updates are shared per membrane. "All membranes"
// applies to the Decisions mode; the graph and Kanban ask for one membrane.

import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type Component,
  type JSX
} from 'solid-js'
import type { Action, AgentOverlay, Decision, ForgeView as ForgeViewDef } from '@sovereign/core'
import ForgePanel from './ForgePanel.js'
import MobileBar, { MenuItem } from './MobileBar.js'
import MobileSheet from './MobileSheet.js'
import { createNarrow, panelsToShow, type DecisionControls, type PanelControls } from './mobile.js'
import ActionsView from './ActionsView.js'
import { loadActionsAcross, openActionCount } from './actions-model.js'
import DecisionsView from './DecisionsView.js'
import { loadDecisionsAcross, openCount } from './decisions-model.js'
import MembraneSelect from './MembraneSelect.js'
import RethinkReport from './RethinkReport.js'
import {
  phaseAfterRuns,
  phaseAfterStart,
  phaseLabel,
  runLinkLabel,
  type RethinkPhase,
  type RethinkRuns
} from './rethink-model.js'
import type { ThreadChoice } from './NodeCard.js'
import { createForgeApi } from './api.js'
import { apiFetch } from '../../lib/api.js'
import {
  addView,
  moveView,
  newViewId,
  removeView,
  seedView,
  shownViews,
  parseArrangement,
  updateView,
  type Arrangement
} from './graphs.js'
import { coalesce, pickScope, scopeKey, scopeMembranes, type MembraneMeta, type MembraneScope } from './membrane.js'
import { parseForgeMode, type ForgeMode, type PanelMode } from './kanban-model.js'
import { useDismiss } from './dismiss.js'
import { wsStore } from '../../ws/index.js'
import { setActiveView } from '../nav/store.js'
import { switchThread, threadKey, threads as storeThreads } from '../threads/store.js'
import { activeWorkspace } from '../workspace/store.js'

const LS_MEMBRANE = 'sovereign:forge:membrane'
const LS_ARRANGEMENT = 'sovereign:forge:arrangement:'
const LS_MODE = 'sovereign:forge:mode'

const readLs = (k: string): string | null => {
  try {
    return localStorage.getItem(k)
  } catch {
    return null
  }
}
const writeLs = (k: string, v: string): void => {
  try {
    localStorage.setItem(k, v)
  } catch {
    /* storage full or disabled */
  }
}

const btn = 'rounded border px-2 py-0.5 text-xs transition-colors disabled:opacity-40 hover:bg-[var(--c-hover-bg)]'
const btnStyle = { 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'var(--c-bg)' }

const ForgeView: Component = () => {
  const api = createForgeApi()
  const [membranes, setMembranes] = createSignal<MembraneMeta[]>([])
  const [membranesLoaded, setMembranesLoaded] = createSignal(false)
  const [chosen, setChosen] = createSignal<string | null>(readLs(LS_MEMBRANE))
  /** A membrane id or ALL_MEMBRANES, from either switcher, a hint button or a decision's source link. */
  const choose = (value: string): void => {
    setChosen(value)
    writeLs(LS_MEMBRANE, value)
  }
  const [views, setViews] = createSignal<ForgeViewDef[]>([])
  const [arrangement, setArrangement] = createSignal<Arrangement>({ mode: 'all' })
  const [overlays, setOverlays] = createSignal<Map<string, AgentOverlay>>(new Map())
  const [refresh, setRefresh] = createSignal(0)
  const [graphsOpen, setGraphsOpen] = createSignal(false)
  let graphsEl: HTMLDivElement | undefined
  useDismiss(
    graphsOpen,
    () => graphsEl,
    () => setGraphsOpen(false)
  )
  const [allThreads, setAllThreads] = createSignal<ThreadChoice[]>([])
  const [notice, setNotice] = createSignal<string | null>(null)
  const [newTitle, setNewTitle] = createSignal('')
  const [rethinkPhase, setRethinkPhase] = createSignal<RethinkPhase>({ phase: 'idle' })
  const [rethinkRuns, setRethinkRuns] = createSignal<RethinkRuns | null>(null)
  const [reportId, setReportId] = createSignal<string | null>(null)
  const [mode, setMode] = createSignal<ForgeMode>(parseForgeMode(readLs(LS_MODE)))
  const pickMode = (next: ForgeMode): void => {
    setMode(next)
    writeLs(LS_MODE, next)
  }
  /** What a graph panel draws in the current mode (Decisions has no panel). */
  const panelMode = (): PanelMode => {
    const m = mode()
    return m === 'decisions' || m === 'actions' ? 'graph' : m
  }
  // Actions: loaded like the decisions, so the tab shows the open count.
  const [actions, setActions] = createSignal<Action[]>([])
  const [actionsLoading, setActionsLoading] = createSignal(false)
  const [actionsError, setActionsError] = createSignal<string | null>(null)
  const openActions = createMemo(() => openActionCount(actions()))
  // Decisions: loaded for the scope whatever the mode, so the button shows the open count.
  const [decisions, setDecisions] = createSignal<Decision[]>([])
  const [decisionsLoading, setDecisionsLoading] = createSignal(false)
  const [decisionsError, setDecisionsError] = createSignal<string | null>(null)
  const openDecisions = createMemo(() => openCount(decisions()))
  /** Nodes an open decision of the membrane names: their state word reads "Decision open". */
  const decisionNodes = createMemo(
    () =>
      new Set(
        decisions()
          .filter((d) => d.status === 'open' && d.source?.kind === 'node')
          .map((d) => d.source!.ref)
      )
  )
  // A decision's source link to a node: back to the graph, the node selected in the first panel.
  const [focusRequest, setFocusRequest] = createSignal<{ id: string; seq: number } | null>(null)
  const selectNode = (id: string, inMembrane: string): void => {
    if (membrane() !== inMembrane) choose(inMembrane)
    pickMode('graph')
    setFocusRequest({ id, seq: (focusRequest()?.seq ?? 0) + 1 })
  }

  const threadMembrane = createMemo(() => storeThreads().find((t) => t.id === threadKey())?.membraneId ?? null)
  const scope = createMemo<MembraneScope>(
    () =>
      pickScope(membranes(), {
        chosen: chosen(),
        threadMembrane: threadMembrane(),
        workspaceId: activeWorkspace()?.orgId
      }),
    { kind: 'none' },
    { equals: (a, b) => scopeKey(a) === scopeKey(b) }
  )
  /** The one membrane the graph, Kanban, views, overlays and rethink work on; null with All (or none). */
  const membrane = createMemo(() => {
    const s = scope()
    return s.kind === 'one' ? s.membrane : null
  })
  const membraneName = (id: string): string | undefined => membranes().find((m) => m.id === id)?.name

  // Another tab (or window) switching membranes: follow it, so this tab never shows one
  // membrane while localStorage, and so the next load, says another.
  onMount(() => {
    const onStorage = (e: StorageEvent): void => {
      if (e.key === LS_MEMBRANE) setChosen(e.newValue)
    }
    window.addEventListener('storage', onStorage)
    onCleanup(() => window.removeEventListener('storage', onStorage))
  })

  onMount(async () => {
    try {
      const res = await apiFetch('/api/membranes')
      if (res.ok) setMembranes(((await res.json()) as { membranes?: MembraneMeta[] }).membranes ?? [])
    } catch {
      /* offline: the switcher stays empty */
    } finally {
      setMembranesLoaded(true)
    }
    try {
      const res = await apiFetch('/api/threads')
      if (res.ok) {
        const data = await res.json()
        setAllThreads(Array.isArray(data) ? data : (data.threads ?? []))
      }
    } catch {
      /* the picker falls back to the store's threads */
    }
  })
  const threadsForPicker = createMemo<ThreadChoice[]>(() => (allThreads().length ? allThreads() : storeThreads()))

  // ── Per-membrane loading: views, overlays, arrangement. ──────────
  const loadOverlay = async (m: string): Promise<void> => {
    try {
      const list = await api.overlay(m)
      if (membrane() === m) setOverlays(new Map(list.map((o) => [o.nodeId, o])))
    } catch {
      /* overlays are decoration; the graph still works */
    }
  }
  createEffect(
    on(membrane, async (m) => {
      setOverlays(new Map())
      setViews([])
      if (!m) return
      setArrangement(parseArrangement(readLs(LS_ARRANGEMENT + m)))
      void loadOverlay(m)
      try {
        const list = await api.views(m)
        if (membrane() === m) setViews(list.length ? list : [seedView(m)])
      } catch {
        if (membrane() === m) setViews([seedView(m)])
      }
    })
  )

  // One load at a time, one more for the calls made during it (forge.updated comes in bursts).
  // An answer for a scope the user has since left never lands: the run for the new scope follows.
  const loadDecisions = coalesce(async (): Promise<void> => {
    const key = scopeKey(scope())
    const ids = scopeMembranes(scope())
    if (!ids.length) {
      setDecisionsLoading(false)
      return
    }
    setDecisionsLoading(true)
    setActionsLoading(true)
    const [res, acts] = await Promise.all([
      loadDecisionsAcross(ids, (m) => api.decisions(m), membraneName),
      loadActionsAcross(ids, (m) => api.actions(m, 'all'), membraneName)
    ])
    if (scopeKey(scope()) !== key) return
    batch(() => {
      // Nothing loaded: keep this scope's last list (a scope change has already cleared it).
      if (res.decisions.length || !res.error) setDecisions(res.decisions)
      setDecisionsError(res.error)
      setDecisionsLoading(false)
      if (acts.actions.length || !acts.error) setActions(acts.actions)
      setActionsError(acts.error)
      setActionsLoading(false)
    })
  })
  // On a scope change (the old scope's list goes at once) and on every forge.updated.
  createEffect(
    on([() => scopeKey(scope()), refresh], ([key], prev) => {
      if (!prev || prev[0] !== key) {
        setDecisions([])
        setDecisionsError(null)
        setActions([])
        setActionsError(null)
      }
      void loadDecisions()
    })
  )

  // ── Live updates. ────────────────────────────────────────────────
  onMount(() => {
    wsStore.subscribe(['forge'])
    const of = (msg: Record<string, unknown>): Record<string, unknown> =>
      (msg?.payload && typeof msg.payload === 'object' ? msg.payload : msg) as Record<string, unknown>
    const offs = [
      wsStore.on('forge.updated', (msg: Record<string, unknown>) => {
        if (scopeMembranes(scope()).includes(of(msg).membrane as string)) setRefresh((n) => n + 1)
      }),
      wsStore.on('forge.rethink', (msg: Record<string, unknown>) => {
        if (of(msg).membrane === membrane()) void loadRuns(membrane()!)
      }),
      wsStore.on('forge.overlay', (msg: Record<string, unknown>) => {
        const p = of(msg)
        if (p.membrane !== membrane()) return
        if (Array.isArray(p.overlays)) setOverlays(new Map((p.overlays as AgentOverlay[]).map((o) => [o.nodeId, o])))
        else void loadOverlay(p.membrane as string)
      })
    ]
    // Overlays carry thread status: refresh them when the tab comes back.
    const onVisible = (): void => {
      if (document.visibilityState === 'visible' && membrane()) void loadOverlay(membrane()!)
    }
    document.addEventListener('visibilitychange', onVisible)
    onCleanup(() => {
      for (const off of offs) off()
      wsStore.unsubscribe(['forge'])
      document.removeEventListener('visibilitychange', onVisible)
    })
  })

  // ── Views: edits save after a short pause. ───────────────────────
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  const commitViews = (next: ForgeViewDef[]): void => {
    setViews(next)
    const m = membrane()
    if (!m) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(async () => {
      try {
        await api.saveViews(m, next)
      } catch (e) {
        setNotice(`Could not save graphs: ${e instanceof Error ? e.message : String(e)}`)
      }
    }, 600)
  }
  onCleanup(() => clearTimeout(saveTimer))
  const setArr = (a: Arrangement): void => {
    setArrangement(a)
    if (membrane()) writeLs(LS_ARRANGEMENT + membrane(), JSON.stringify(a))
  }
  const shown = createMemo(() => shownViews(views(), arrangement()))
  // Panels key by view id: editing a view's filters must not remount its panel (and drop its window).
  const shownIds = createMemo(() => shown().map((v) => v.id), undefined, {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
  })
  const viewById = (id: string): ForgeViewDef | undefined => views().find((v) => v.id === id)

  const act = async (label: string, fn: () => Promise<void>): Promise<void> => {
    setNotice(`${label}…`)
    try {
      await fn()
      setNotice(`${label}: started`)
    } catch (e) {
      setNotice(`${label} failed: ${e instanceof Error ? e.message : String(e)}`)
    }
    setTimeout(() => setNotice(null), 4000)
  }

  // ── Rethink (Loop 2): status line, latest run, report. ──────────────
  const loadRuns = async (m: string): Promise<void> => {
    try {
      const runs = await api.rethinkRuns(m)
      if (membrane() !== m) return
      setRethinkRuns(runs)
      setRethinkPhase(phaseAfterRuns(rethinkPhase(), runs))
    } catch {
      /* no rethink on this server: the controls stay quiet */
    }
  }
  createEffect(
    on(membrane, (m) => {
      setRethinkRuns(null)
      setRethinkPhase({ phase: 'idle' })
      setReportId(null)
      if (m) void loadRuns(m)
    })
  )
  const rethinkNow = async (): Promise<void> => {
    const m = membrane()
    if (!m) return
    setRethinkPhase({ phase: 'starting' })
    try {
      setRethinkPhase(phaseAfterStart(await api.rethink(m)))
    } catch (e) {
      setRethinkPhase({ phase: 'failed', error: e instanceof Error ? e.message : String(e) })
    }
    void loadRuns(m)
  }

  const openThread = (id: string): void => {
    setActiveView('workspace')
    switchThread(id)
  }

  // ── Phone layout: one slim bar, the rest behind Filters and ⋯ ─────────
  const narrow = createNarrow()
  const [panelControls, setPanelControls] = createSignal<PanelControls | null>(null)
  const [decisionControls, setDecisionControls] = createSignal<DecisionControls | null>(null)
  const [graphsSheet, setGraphsSheet] = createSignal(false)
  /** Decisions and Actions are lists, not graph panels: no panel controls. */
  const listMode = (): boolean => mode() === 'decisions' || mode() === 'actions'
  // The Actions list keeps its filters in the list itself.
  const modeControls = () =>
    mode() === 'actions' ? null : mode() === 'decisions' ? decisionControls() : panelControls()
  const mobileFilterCount = (): number | null => {
    const c = modeControls()
    return c ? c.filterCount() : null
  }
  const openMobileFilters = (): void => {
    modeControls()?.openFilters()
  }
  const rethinkBusy = (): boolean => rethinkPhase().phase === 'starting' || rethinkPhase().phase === 'running'

  /** The saved graphs: show all or one, reorder, remove, add (desktop dropdown and phone sheet). */
  const graphsBody = (): JSX.Element => (
    <>
      <button
        class="mb-1 w-full rounded px-2 py-1 text-left hover:bg-[var(--c-hover-bg)] max-sm:min-h-10"
        style={{ color: arrangement().mode === 'all' ? 'var(--c-accent)' : 'var(--c-text)' }}
        onClick={() => setArr({ mode: 'all' })}
      >
        {narrow() ? 'Show all (a phone shows the first)' : 'Show all, stacked'}
      </button>
      <For each={views()}>
        {(v, i) => (
          <div class="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-[var(--c-hover-bg)]">
            <button
              class="min-w-0 flex-1 truncate px-1 text-left max-sm:min-h-10"
              style={{
                color:
                  arrangement().mode === 'solo' && (arrangement() as { id: string }).id === v.id
                    ? 'var(--c-accent)'
                    : 'var(--c-text)'
              }}
              title="Show this graph alone"
              onClick={() => setArr({ mode: 'solo', id: v.id })}
              data-testid="forge-graph-solo"
            >
              {v.title}
            </button>
            <button
              class="max-sm:h-10 max-sm:w-10"
              title="Move up"
              disabled={i() === 0}
              onClick={() => commitViews(moveView(views(), v.id, -1))}
            >
              ↑
            </button>
            <button
              class="max-sm:h-10 max-sm:w-10"
              title="Move down"
              disabled={i() === views().length - 1}
              onClick={() => commitViews(moveView(views(), v.id, 1))}
            >
              ↓
            </button>
            <button
              class="max-sm:h-10 max-sm:w-10"
              title="Remove graph"
              disabled={views().length <= 1}
              onClick={() => commitViews(removeView(views(), v.id))}
              data-testid="forge-graph-remove"
            >
              ✕
            </button>
          </div>
        )}
      </For>
      <div class="mt-2 flex gap-1">
        <input
          class="min-w-0 flex-1 rounded border px-1.5 py-0.5 max-sm:h-10 max-sm:text-sm"
          style={btnStyle}
          placeholder="New graph title"
          value={newTitle()}
          onInput={(e) => setNewTitle(e.currentTarget.value)}
          data-testid="forge-graph-title"
        />
        <button
          class={`${btn} max-sm:min-h-10 max-sm:px-4`}
          style={btnStyle}
          disabled={!membrane()}
          onClick={() => {
            const m = membrane()
            if (!m) return
            commitViews(addView(views(), m, newTitle() || `Graph ${views().length + 1}`, newViewId(views())))
            setNewTitle('')
          }}
          data-testid="forge-graph-add"
        >
          Add
        </button>
      </div>
    </>
  )

  /** The phone ⋯ menu: the status line, then every header action the bar leaves out. */
  const mobileMenu = (close: () => void): JSX.Element => {
    const run = (fn: () => void) => () => {
      close()
      fn()
    }
    return (
      <>
        <Show when={!listMode() ? panelControls() : null}>
          {(c) => (
            <div
              class="px-4 pt-2 pb-1 text-xs"
              style={{ color: 'var(--c-text-muted)' }}
              data-testid="forge-mobile-status"
            >
              {c().status().join(' · ')}
              <Show when={c().error()}>
                <div style={{ color: 'var(--c-error, #ef4444)' }} data-testid="forge-error">
                  {c().error()}
                </div>
              </Show>
            </div>
          )}
        </Show>
        <Show when={membrane()}>
          <MenuItem
            label={`Graphs (${views().length})`}
            hint={shown()[0]?.title}
            onClick={run(() => setGraphsSheet(true))}
            testid="forge-graphs"
          />
        </Show>
        <Show when={!listMode() ? panelControls() : null}>
          {(c) => (
            <>
              <MenuItem label={`◆ ${c().treeLabel()}`} onClick={run(c().openTree)} testid="forge-tree-toggle" />
              <MenuItem
                label="← History"
                hint="three more weeks"
                disabled={c().historyDisabled()}
                onClick={run(c().history)}
                testid="forge-history"
              />
              <Show when={c().canFit()}>
                <MenuItem label="Fit" onClick={run(c().fit)} testid="forge-fit" />
              </Show>
            </>
          )}
        </Show>
        <div class="my-1 border-t" style={{ 'border-color': 'var(--c-border)' }} />
        <MenuItem
          label="Sync now"
          disabled={!membrane()}
          onClick={run(() => void act('Sync', () => api.sync(membrane()!)))}
          testid="forge-sync"
        />
        <MenuItem
          label="Rethink now"
          hint={phaseLabel(rethinkPhase()) || undefined}
          disabled={!membrane() || rethinkBusy()}
          onClick={run(() => void rethinkNow())}
          testid="forge-rethink"
        />
        <Show when={rethinkRuns()?.runs[0]}>
          {(r) => (
            <MenuItem
              label="Last rethink"
              hint={runLinkLabel(r()).replace(/^Last rethink:\s*/, '')}
              onClick={run(() => setReportId(r().id))}
              testid="forge-rethink-last"
            />
          )}
        </Show>
      </>
    )
  }

  return (
    <div
      class="flex h-full min-h-0 flex-col"
      style={{ background: 'var(--c-bg)', color: 'var(--c-text)' }}
      data-testid="forge-view"
    >
      <Show when={narrow()}>
        <MobileBar
          mode={mode()}
          onMode={pickMode}
          openDecisions={openDecisions()}
          openActions={openActions()}
          membranes={membranes()}
          scope={scope()}
          onMembrane={choose}
          filterCount={mobileFilterCount()}
          onFilters={openMobileFilters}
          menu={mobileMenu}
        />
        <Show when={graphsSheet()}>
          <MobileSheet
            title={`Graphs (${views().length})`}
            onClose={() => setGraphsSheet(false)}
            testid="forge-graphs-sheet"
          >
            <div class="p-3 text-sm" data-testid="forge-graphs-menu">
              {graphsBody()}
            </div>
          </MobileSheet>
        </Show>
        <Show when={notice()}>
          <div
            class="pointer-events-none fixed inset-x-0 bottom-20 z-[63] flex justify-center px-4"
            data-testid="forge-notice"
          >
            <span
              class="rounded-full border px-3 py-1.5 text-xs shadow-lg"
              style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
            >
              {notice()}
            </span>
          </div>
        </Show>
      </Show>
      <Show when={!narrow()}>
        <div
          class="flex flex-wrap items-center gap-2 border-b px-3 py-1.5"
          style={{ 'border-color': 'var(--c-border)' }}
        >
          <MembraneSelect
            class="rounded border px-2 py-0.5 text-xs"
            style={btnStyle}
            membranes={membranes()}
            scope={scope()}
            onChoose={choose}
          />

          <div class="relative" ref={graphsEl} classList={{ hidden: !membrane() }}>
            <button
              class={btn}
              style={btnStyle}
              onClick={() => setGraphsOpen(!graphsOpen())}
              data-testid="forge-graphs"
            >
              Graphs ({views().length}) ▾
            </button>
            <Show when={graphsOpen()}>
              <div
                class="absolute top-full left-0 z-[61] mt-1 w-72 rounded border p-2 text-xs shadow-lg"
                style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                data-testid="forge-graphs-menu"
              >
                {graphsBody()}
              </div>
            </Show>
          </div>
          <div class="flex" role="tablist" data-testid="forge-mode">
            <For
              each={[
                { mode: 'graph' as const, label: (): string => 'Graph', title: 'Show the work graph' },
                {
                  mode: 'kanban' as const,
                  label: (): string => 'Kanban',
                  title: 'Show the immediate items as a Kanban'
                },
                { mode: 'outline' as const, label: (): string => 'Outline', title: 'Show the work as a text tree' },
                {
                  mode: 'decisions' as const,
                  label: (): string => `Decisions (${openDecisions()} open)`,
                  title: 'Questions agents left for you; resolve several at once'
                },
                {
                  mode: 'actions' as const,
                  label: (): string => `Actions (${openActions()} open)`,
                  title: 'Things to do that agents or you left here'
                }
              ]}
            >
              {(m, i) => (
                <button
                  class={`border px-2 py-0.5 text-xs transition-colors hover:bg-[var(--c-hover-bg)] ${i() === 0 ? 'rounded-l' : ''} ${i() === 4 ? 'rounded-r' : ''} ${i() > 0 ? '-ml-px' : ''}`}
                  style={{
                    ...btnStyle,
                    ...(mode() === m.mode
                      ? { color: 'var(--c-accent)', 'border-color': 'var(--c-accent)', 'z-index': 1 }
                      : {})
                  }}
                  role="tab"
                  aria-selected={mode() === m.mode}
                  onClick={() => pickMode(m.mode)}
                  title={m.title}
                  data-testid={`forge-mode-${m.mode}`}
                >
                  {m.label()}
                </button>
              )}
            </For>
          </div>
          <span class="flex-1" />
          <Show when={notice()}>
            <span class="text-xs" style={{ color: 'var(--c-text-muted)' }} data-testid="forge-notice">
              {notice()}
            </span>
          </Show>
          <button
            class={btn}
            style={btnStyle}
            disabled={!membrane()}
            title={membrane() ? undefined : 'Pick one membrane to sync'}
            onClick={() => act('Sync', () => api.sync(membrane()!))}
            data-testid="forge-sync"
          >
            Sync now
          </button>
          <Show when={phaseLabel(rethinkPhase())}>
            <span class="text-xs" style={{ color: 'var(--c-text-muted)' }} data-testid="forge-rethink-status">
              {phaseLabel(rethinkPhase())}
            </span>
          </Show>
          <Show when={rethinkRuns()?.runs[0]}>
            {(r) => (
              <button
                class="text-xs hover:underline"
                style={{ color: 'var(--c-accent)' }}
                onClick={() => setReportId(r().id)}
                title="Open the run report"
                data-testid="forge-rethink-last"
              >
                {runLinkLabel(r())}
              </button>
            )}
          </Show>
          <button
            class={btn}
            style={btnStyle}
            disabled={!membrane() || rethinkBusy()}
            title={membrane() ? undefined : 'Pick one membrane to rethink'}
            onClick={() => void rethinkNow()}
            data-testid="forge-rethink"
          >
            Rethink now
          </button>
        </div>
      </Show>

      <Show when={reportId() && membrane() ? { id: reportId()!, m: membrane()! } : null}>
        {(r) => (
          <RethinkReport
            membrane={r().m}
            api={api}
            runs={rethinkRuns()?.runs ?? []}
            runId={r().id}
            threadId={rethinkRuns()?.threadId ?? null}
            onOpenThread={(id) => {
              setReportId(null)
              openThread(id)
            }}
            onClose={() => setReportId(null)}
          />
        )}
      </Show>

      <Show
        when={scope().kind !== 'none'}
        fallback={
          <div class="flex flex-1 items-center justify-center text-sm" style={{ color: 'var(--c-text-muted)' }}>
            {membranesLoaded() ? 'No membrane to show.' : 'Loading membranes…'}
          </div>
        }
      >
        <Show
          when={!listMode()}
          fallback={
            <Show
              when={mode() === 'actions'}
              fallback={
                <DecisionsView
                  all={scope().kind === 'all'}
                  membranes={membranes()}
                  api={api}
                  decisions={decisions()}
                  loading={decisionsLoading()}
                  error={decisionsError()}
                  reload={loadDecisions}
                  threads={threadsForPicker}
                  onOpenThread={openThread}
                  onSelectNode={selectNode}
                  narrow={narrow()}
                  onMobileControls={(c) => setDecisionControls(() => c)}
                />
              }
            >
              <ActionsView
                all={scope().kind === 'all'}
                membranes={membranes()}
                api={api}
                actions={actions()}
                loading={actionsLoading()}
                error={actionsError()}
                reload={loadDecisions}
                threads={threadsForPicker}
                onOpenThread={openThread}
                membrane={membrane()}
              />
            </Show>
          }
        >
          <Show
            when={membrane()}
            fallback={
              <div
                class="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-sm"
                style={{ color: 'var(--c-text-muted)' }}
                data-testid="forge-pick-membrane"
              >
                <span>The {mode()} view shows one membrane at a time. Pick one:</span>
                <div class="flex flex-wrap justify-center gap-2">
                  <For each={membranes()}>
                    {(m) => (
                      <button
                        class={`${btn} max-sm:min-h-10 max-sm:px-3 max-sm:text-sm`}
                        style={btnStyle}
                        onClick={() => choose(m.id)}
                      >
                        {m.name}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            }
          >
            {(m) => (
              <div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
                <For each={panelsToShow(shownIds(), narrow())}>
                  {(id, i) => (
                    <Show when={viewById(id)}>
                      {(v) => (
                        <ForgePanel
                          membrane={m()}
                          view={v()}
                          api={api}
                          overlays={overlays}
                          refresh={refresh}
                          threads={threadsForPicker}
                          onViewChange={(patch) => commitViews(updateView(views(), id, patch))}
                          onOpenThread={openThread}
                          fill={narrow() || shownIds().length === 1}
                          narrow={narrow()}
                          onMobileControls={(c) => {
                            if (i() === 0) setPanelControls(() => c)
                          }}
                          mode={panelMode()}
                          openDecisionNodes={decisionNodes()}
                          focusRequest={() => (i() === 0 ? focusRequest() : null)}
                        />
                      )}
                    </Show>
                  )}
                </For>
              </div>
            )}
          </Show>
        </Show>
      </Show>
    </div>
  )
}

export default ForgeView
