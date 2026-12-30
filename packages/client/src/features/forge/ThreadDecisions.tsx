// The open thread's Forge decisions, actions and work: a header badge with the open count
// of all three (hidden at zero) and a panel with a Decisions, an Actions and a Work tab (the
// PRs and issues the thread owns), each for this thread only, so a decision can be answered
// where it was asked. The list is DecisionsView itself, with its filters
// kept in the panel (never in the Forge view's saved filters).

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type Component } from 'solid-js'
import { Portal } from 'solid-js/web'
import type { Action, Decision } from '@sovereign/core'
import { apiFetch } from '../../lib/api.js'
import { createForgeApi } from './api.js'
import { loadActionsAcross, openActionCountForThread, actionsOfThread } from './actions-model.js'
import ActionsView from './ActionsView.js'
import { loadDecisionsAcross } from './decisions-model.js'
import DecisionsView from './DecisionsView.js'
import { coalesce, type MembraneMeta } from './membrane.js'
import MobileSheet from './MobileSheet.js'
import { createNarrow, type DecisionControls } from './mobile.js'
import { decisionsOfThread, openCountForThread } from './thread-decisions-model.js'
import { wsStore } from '../../ws/index.js'
import { setActiveAgentTab, setActiveView } from '../nav/store.js'
import { switchThread, threadKey, threads as storeThreads } from '../threads/store.js'
import { itemsApi, wsTaskEvents } from './work-api.js'
import { openWorkCount, type WorkItem } from './work-model.js'
import WorkView from './WorkView.js'
import { panelOpen, panelTab, setPanelOpen, setPanelTab } from './thread-panel.js'
import { closeWorkCard, openWorkCard, syncWorkCard, workCard } from './work-card.js'

const [tab, setTab] = [panelTab, setPanelTab]
const [open, setOpen] = [panelOpen, setPanelOpen]

/** Decisions are stored per membrane, and one can be addressed to a thread of another: read them all. */
async function loadMembranes(): Promise<MembraneMeta[]> {
  const res = await apiFetch('/api/membranes')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return ((await res.json()) as { membranes?: MembraneMeta[] }).membranes ?? []
}

const ThreadDecisions: Component = () => {
  const api = createForgeApi()
  const narrow = createNarrow()
  const [all, setAll] = createSignal<Decision[]>([])
  const [allActions, setAllActions] = createSignal<Action[]>([])
  const [work, setWork] = createSignal<WorkItem[]>([])
  const [workError, setWorkError] = createSignal<string | null>(null)
  const [membranes, setMembranes] = createSignal<MembraneMeta[]>([])
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [controls, setControls] = createSignal<DecisionControls | null>(null)

  const thread = createMemo(() => threadKey())
  const decisionCount = createMemo(() => openCountForThread(all(), thread()))
  const actionCount = createMemo(() => openActionCountForThread(allActions(), thread()))
  const workCount = createMemo(() => openWorkCount(work()))
  /** The badge counts what waits on this thread: open decisions, open actions and the PRs and issues it owns. */
  const count = createMemo(() => decisionCount() + actionCount() + workCount())
  const mine = createMemo(() => decisionsOfThread(all(), thread()))
  const myActions = createMemo(() => actionsOfThread(allActions(), thread()))
  const currentMembrane = createMemo(() => storeThreads().find((t) => t.id === thread())?.membraneId ?? null)

  const load = coalesce(async (): Promise<void> => {
    setLoading(true)
    try {
      const ms = await loadMembranes()
      const ids = ms.map((m) => m.id)
      const nameOfMembrane = (id: string) => ms.find((m) => m.id === id)?.name
      const [res, acts] = await Promise.all([
        loadDecisionsAcross(ids, (m) => api.decisions(m), nameOfMembrane),
        loadActionsAcross(ids, (m) => api.actions(m, 'all'), nameOfMembrane)
      ])
      setMembranes(ms)
      setAll(res.decisions)
      setAllActions(acts.actions)
      setError([res.error, acts.error].filter(Boolean).join('; ') || null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  })
  /** The thread's items, finished ones included; a late answer for another thread is dropped. */
  const loadWork = coalesce(async (): Promise<void> => {
    const id = thread()
    if (!id) {
      setWork([])
      return
    }
    try {
      const next = await itemsApi.list(id, true)
      if (id !== thread()) return
      setWork(next)
      syncWorkCard(id, next)
      setWorkError(null)
    } catch (e) {
      if (id === thread()) setWorkError(e instanceof Error ? e.message : String(e))
    }
  })
  // Decisions emit forge.updated, often in bursts: each asks for a load, and coalesce runs them one at a time.
  onMount(() => {
    void load()
    void loadWork()
    wsStore.subscribe(['forge'])
    onCleanup(
      wsStore.on('forge.updated', () => {
        void load()
        void loadWork()
      })
    )
    onCleanup(wsTaskEvents(() => void loadWork()))
  })
  // Another thread, another list.
  createEffect(
    on(
      thread,
      () => {
        setOpen(false)
        closeWorkCard()
        setWork([])
        void loadWork()
      },
      { defer: true }
    )
  )

  // A card closed after a Move or Release: read the list now, not on the next task event.
  createEffect(
    on(
      workCard,
      (card, prev) => {
        if (prev && !card) void loadWork()
      },
      { defer: true }
    )
  )

  const openThread = (id: string): void => {
    setOpen(false)
    if (id === thread()) return
    setActiveView('workspace')
    switchThread(id)
  }
  const selectNode = (): void => {
    setOpen(false)
    setActiveAgentTab('forge')
    setActiveView('agent')
  }

  const list = () => (
    <DecisionsView
      all
      membranes={membranes()}
      api={api}
      decisions={mine()}
      loading={loading()}
      error={error()}
      reload={load}
      threads={() => storeThreads()}
      onOpenThread={openThread}
      onSelectNode={selectNode}
      narrow={narrow()}
      onMobileControls={(c) => setControls(() => c)}
      local
    />
  )

  const actionsList = () => (
    <ActionsView
      api={api}
      actions={myActions()}
      membranes={membranes()}
      loading={loading()}
      error={error()}
      reload={load}
      threads={() => storeThreads()}
      onOpenThread={openThread}
      membrane={currentMembrane()}
      local
      threadId={thread()}
    />
  )
  const workList = () => (
    <WorkView
      threadId={thread()}
      items={work()}
      loading={loading()}
      error={workError()}
      threads={storeThreads().filter((t) => t.presence !== 'internal' && !t.archived)}
      api={itemsApi}
      reload={loadWork}
      onOpenCard={(item) => openWorkCard(thread(), item)}
    />
  )
  const body = () => (
    <Show
      when={tab() === 'work'}
      fallback={
        <Show when={tab() === 'actions'} fallback={list()}>
          {actionsList()}
        </Show>
      }
    >
      {workList()}
    </Show>
  )
  const tabs = () => (
    <div class="flex flex-1 gap-1" role="tablist">
      <For
        each={[
          { id: 'decisions' as const, label: 'Decisions', n: decisionCount() },
          { id: 'actions' as const, label: 'Actions', n: actionCount() },
          { id: 'work' as const, label: 'Work', n: workCount() }
        ]}
      >
        {(t) => (
          <button
            role="tab"
            aria-selected={tab() === t.id}
            class="min-h-8 cursor-pointer rounded-full border px-3 text-sm font-semibold"
            style={{
              'border-color': tab() === t.id ? 'var(--c-accent)' : 'var(--c-border)',
              color: tab() === t.id ? 'var(--c-accent)' : 'var(--c-text)',
              background: 'var(--c-bg)'
            }}
            onClick={() => setTab(t.id)}
            data-testid={`thread-${t.id}-tab`}
          >
            {t.label}
            <Show when={t.n > 0}>
              <span class="ml-1.5 text-xs opacity-70">{t.n}</span>
            </Show>
          </button>
        )}
      </For>
    </div>
  )

  return (
    <Show when={count() > 0 || open()}>
      <button
        class="inline-flex h-5 min-w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border-none px-1 text-xs leading-none font-medium"
        style={{ background: 'var(--c-accent)', color: '#fff' }}
        onClick={() => {
          // Nothing to answer, only PRs and issues to watch: open on them.
          if (!open() && decisionCount() + actionCount() === 0 && workCount() > 0) setTab('work')
          setOpen(!open())
        }}
        title="Open decisions, actions and work"
        aria-label={`Open decisions, actions and work: ${count()}`}
        data-testid="thread-decisions-badge"
      >
        {count()}
      </button>
      <Show when={open()}>
        <Show
          when={!narrow()}
          fallback={
            <MobileSheet
              title="Decisions, actions and work"
              tall
              onClose={() => setOpen(false)}
              testid="thread-decisions-panel"
            >
              <div class="flex h-full min-h-0 flex-col">
                <div class="flex px-3 pt-2">{tabs()}</div>
                <Show when={tab() === 'decisions' ? controls() : null}>
                  {(c) => (
                    <div class="flex justify-end px-3 pt-2">
                      <button
                        class="min-h-10 rounded-full border px-3 text-sm"
                        style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
                        onClick={() => c().openFilters()}
                      >
                        Filters{c().filterCount() ? ` (${c().filterCount()})` : ''}
                      </button>
                    </div>
                  )}
                </Show>
                {body()}
              </div>
            </MobileSheet>
          }
        >
          <Portal>
            <div
              class="fixed inset-0 z-[120]"
              onClick={(e) => {
                if (e.target === e.currentTarget) setOpen(false)
              }}
            >
              <div
                class="absolute top-0 right-0 bottom-0 flex w-[min(520px,100vw)] flex-col border-l shadow-xl"
                style={{
                  background: 'var(--c-bg-raised)',
                  'border-color': 'var(--c-border)',
                  color: 'var(--c-text)'
                }}
                data-testid="thread-decisions-panel"
              >
                <div class="flex items-center gap-2 border-b px-4 py-2" style={{ 'border-color': 'var(--c-border)' }}>
                  {tabs()}
                  <button
                    class="h-7 w-7 text-lg"
                    style={{ color: 'var(--c-text-muted)' }}
                    onClick={() => setOpen(false)}
                    aria-label="Close"
                    title="Close"
                  >
                    ✕
                  </button>
                </div>
                {body()}
              </div>
            </div>
          </Portal>
        </Show>
      </Show>
    </Show>
  )
}

export default ThreadDecisions
