// The Goals tab: one card per goal, in two views. "By goal" nests sub-goals under their goal. "By concept" files
// each goal under the concept pages it aims at. A tap opens the drill-down: a side panel, or a bottom sheet on the
// phone. Read-only: Sovereign cannot yet tell a person's request from an agent's, so nothing here writes a goal.

import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Component } from 'solid-js'
import type { GoalAssessment } from '@sovereign/core'
import { wsStore } from '../../ws/index.js'
import { coalesce } from '../forge/membrane.js'
import MobileSheet from '../forge/MobileSheet.js'
import { createNarrow } from '../forge/mobile.js'
import GoalDetail from './GoalDetail.js'
import { GoalCardView } from './GoalCard.js'
import { createGoalMembrane, GoalMembraneSelect } from './goal-membrane.js'
import {
  baselineFor,
  conceptGroups,
  goalTree,
  readSeen,
  sinceYouLooked,
  sortGoals,
  writeSeen,
  type Goal,
  type GoalNode
} from './goal-model.js'
import { fetchGoalHistory, fetchGoals } from './goals-api.js'

type View = 'goal' | 'concept'
const VIEW_KEY = 'sovereign:goals:view'
/** How far back the seen-time comparison reads. */
const HISTORY_WINDOW = 200

const readView = (): View => {
  try {
    return localStorage.getItem(VIEW_KEY) === 'concept' ? 'concept' : 'goal'
  } catch {
    return 'goal'
  }
}

const VIEWS: Array<{ id: View; label: string }> = [
  { id: 'goal', label: 'By goal' },
  { id: 'concept', label: 'By concept' }
]

const GoalsView: Component = () => {
  const project = createGoalMembrane()
  const narrow = createNarrow()
  const [view, setView] = createSignal<View>(readView())
  const [goals, setGoals] = createSignal<Goal[]>([])
  const [records, setRecords] = createSignal<Map<string, GoalAssessment[]>>(new Map())
  const [seen, setSeen] = createSignal<Map<string, string>>(new Map())
  const [open, setOpen] = createSignal<string | null>(null)
  const [loaded, setLoaded] = createSignal(false)
  const [error, setError] = createSignal(false)

  const pickView = (v: View): void => {
    setView(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch {
      /* storage full or disabled */
    }
  }

  const load = coalesce(async () => {
    const membrane = project.current()
    if (!membrane) return
    try {
      const [cards, history] = await Promise.all([
        fetchGoals(membrane),
        fetchGoalHistory(membrane, { limit: HISTORY_WINDOW }).catch(() => [] as GoalAssessment[])
      ])
      const byGoal = new Map<string, GoalAssessment[]>()
      for (const r of history) byGoal.set(r.goal, [...(byGoal.get(r.goal) ?? []), r])
      // The first time a goal shows, its seen time is now: later changes show against that.
      const marks = new Map<string, string>()
      for (const g of cards) {
        let at = readSeen(g.id)
        if (!at) {
          at = new Date().toISOString()
          writeSeen(g.id, at)
        }
        marks.set(g.id, at)
      }
      setRecords(byGoal)
      setSeen(marks)
      setGoals(cards)
      setError(false)
    } catch {
      setError(true)
    }
    setLoaded(true)
  })

  createEffect(() => {
    project.current()
    void load()
  })

  onMount(() => {
    wsStore.subscribe(['goals'])
    const again = () => void load()
    const offs = [wsStore.on('goal.changed', again), wsStore.on('goal.assessed', again)]
    onCleanup(() => {
      offs.forEach((off) => off())
      wsStore.unsubscribe(['goals'])
    })
  })

  const since = (g: Goal): string | undefined => {
    const at = seen().get(g.id)
    return at ? sinceYouLooked(g.assessment, baselineFor(records().get(g.id) ?? [], at)) : undefined
  }

  const select = (id: string): void => {
    setOpen(id)
    const now = new Date().toISOString()
    writeSeen(id, now)
    setSeen((m) => new Map(m).set(id, now))
  }

  const selected = createMemo(() => goals().find((g) => g.id === open()))
  const subGoals = (g: Goal): Goal[] => sortGoals(goals().filter((c) => c.parent === g.id))

  const card = (g: Goal) => (
    <GoalCardView goal={g} since={since(g)} selected={open() === g.id} onOpen={() => select(g.id)} />
  )

  const Rows: Component<{ nodes: GoalNode[] }> = (p) => (
    <For each={p.nodes}>
      {(n) => (
        <div class="flex min-w-0 flex-col gap-2">
          {card(n.goal)}
          <Show when={n.children.length}>
            <div class="ml-3 flex min-w-0 flex-col gap-2 border-l pl-2" style={{ 'border-color': 'var(--c-border)' }}>
              <Rows nodes={n.children} />
            </div>
          </Show>
        </div>
      )}
    </For>
  )

  const detail = () => (
    <Show when={selected()}>{(g) => <GoalDetail goal={g()} subGoals={subGoals(g())} onOpenGoal={select} />}</Show>
  )

  return (
    <div class="flex h-full min-h-0 min-w-0 flex-col" data-testid="goals-view">
      <div
        class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2"
        style={{ 'border-color': 'var(--c-border)' }}
      >
        <h2 class="m-0 mr-auto text-sm font-semibold" style={{ color: 'var(--c-text-heading)' }}>
          Goals
        </h2>
        <GoalMembraneSelect state={project} />
        <div class="flex" role="tablist" data-testid="goals-views">
          <For each={VIEWS}>
            {(v, i) => (
              <button
                type="button"
                role="tab"
                aria-selected={view() === v.id}
                class={`min-h-8 cursor-pointer border px-3 text-xs ${i() === 0 ? 'rounded-l' : "-ml-px rounded-r"}`}
                style={{
                  background: 'var(--c-bg)',
                  color: view() === v.id ? 'var(--c-accent)' : 'var(--c-text)',
                  'border-color': view() === v.id ? 'var(--c-accent)' : 'var(--c-border)',
                  'z-index': view() === v.id ? 1 : 0
                }}
                onClick={() => pickView(v.id)}
                data-testid={`goals-view-${v.id}`}
              >
                {v.label}
              </button>
            )}
          </For>
        </div>
      </div>

      <div class="flex min-h-0 flex-1">
        <div class="min-h-0 min-w-0 flex-1 overflow-y-auto p-3" data-testid="goals-list">
          <Show when={error()}>
            <div class="mb-3 flex items-center gap-2 text-xs" style={{ color: 'var(--c-error)' }}>
              <span>Couldn't load goals.</span>
              <button
                type="button"
                class="min-h-8 cursor-pointer rounded border px-2"
                style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'var(--c-bg)' }}
                onClick={() => void load()}
              >
                Try again
              </button>
            </div>
          </Show>
          <Show when={loaded() && !error() && goals().length === 0}>
            <p class="text-xs" style={{ color: 'var(--c-text-muted)' }}>
              No goals yet.
            </p>
          </Show>
          <div class="mx-auto flex max-w-3xl min-w-0 flex-col gap-2">
            <Show
              when={view() === 'goal'}
              fallback={
                <For each={conceptGroups(goals())}>
                  {(group) => (
                    <section class="mb-2 flex min-w-0 flex-col gap-2" data-testid="goal-concept">
                      <h3
                        class="m-0 text-[11px] font-semibold tracking-wide uppercase"
                        style={{ color: 'var(--c-text-muted)' }}
                        data-testid="goal-concept-title"
                      >
                        {group.label}
                      </h3>
                      <For each={group.goals}>{(g) => card(g)}</For>
                    </section>
                  )}
                </For>
              }
            >
              <Rows nodes={goalTree(goals())} />
            </Show>
          </div>
        </div>
        <Show when={!narrow() && selected()}>
          <aside
            class="min-h-0 w-[24rem] max-w-[45%] shrink-0 overflow-y-auto border-l"
            style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
            data-testid="goal-panel"
          >
            {detail()}
          </aside>
        </Show>
      </div>

      <Show when={narrow() && selected()}>
        <MobileSheet title="Goal" onClose={() => setOpen(null)} tall testid="goal-sheet">
          {detail()}
        </MobileSheet>
      </Show>
    </div>
  )
}

export default GoalsView
