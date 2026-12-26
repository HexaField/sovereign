// The Timeline's Goals setting (plan §5.6): the goals' assessment history, newest first. One entry is one
// assessment, written as the goal's title, its status and progress then, and its state line. A tap opens the
// record's state text, drift claim, blockers and questions. It pages with `before`.

import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Component } from 'solid-js'
import type { GoalAssessment } from '@sovereign/core'
import { wsStore } from '../../ws/index.js'
import { coalesce } from '../forge/membrane.js'
import { formatRelative, groupByDay } from '../timeline/timeline-model.js'
import { STATUS_COLOR } from './GoalCard.js'
import { createGoalMembrane, GoalMembraneSelect } from './goal-membrane.js'
import { recordWords } from './goal-model.js'
import { fetchGoalHistory } from './goals-api.js'

const PAGE = 50

const GoalsTimeline: Component = () => {
  const project = createGoalMembrane()
  const [records, setRecords] = createSignal<GoalAssessment[]>([])
  const [more, setMore] = createSignal(false)
  const [loaded, setLoaded] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal(false)
  const [open, setOpen] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())

  const groups = createMemo(() =>
    groupByDay(
      records().map((r) => ({ at: r.assessedAt, r })),
      now()
    )
  )

  /** The first page again: the newest records, so live changes show. */
  const reload = coalesce(async () => {
    const membrane = project.current()
    if (!membrane) return
    try {
      const page = await fetchGoalHistory(membrane, { limit: PAGE })
      setRecords(page)
      setMore(page.length === PAGE)
      setError(false)
    } catch {
      setError(true)
    }
    setLoaded(true)
  })

  async function older(): Promise<void> {
    const membrane = project.current()
    const last = records()[records().length - 1]
    if (!membrane || !last || loading()) return
    setLoading(true)
    try {
      const page = await fetchGoalHistory(membrane, { limit: PAGE, before: last.assessedAt })
      setRecords((cur) => [...cur, ...page.filter((p) => !cur.some((c) => c.id === p.id))])
      setMore(page.length === PAGE)
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }

  createEffect(() => {
    project.current()
    void reload()
  })

  onMount(() => {
    wsStore.subscribe(['goals'])
    const again = () => void reload()
    const offs = [wsStore.on('goal.assessed', again), wsStore.on('goal.changed', again)]
    const tick = setInterval(() => setNow(Date.now()), 30_000)
    onCleanup(() => {
      offs.forEach((off) => off())
      wsStore.unsubscribe(['goals'])
      clearInterval(tick)
    })
  })

  const Evidence: Component<{ r: GoalAssessment }> = (p) => {
    const drift = () => (p.r.drift && p.r.drift.level !== 'none' ? p.r.drift.text : undefined)
    const part = (title: string, lines: string[]) => (
      <Show when={lines.length}>
        <p class="m-0 mt-1 break-words" data-testid="goal-record-part">
          <span style={{ color: 'var(--c-text-muted)' }}>{title}: </span>
          {lines.join(' ')}
        </p>
      </Show>
    )
    return (
      <div class="mt-1 text-xs" data-testid="goal-record-detail">
        <p class="m-0 break-words whitespace-pre-wrap">{p.r.stateText || 'No summary.'}</p>
        {part('Drift', drift() ? [drift()!] : [])}
        {part(
          'Blocked by',
          p.r.blockers.map((b) => b.text)
        )}
        {part(
          'Open questions',
          p.r.openQuestions.map((q) => q.text)
        )}
      </div>
    )
  }

  return (
    <div class="min-h-0 flex-1 overflow-y-auto px-3 py-2" data-testid="goals-timeline">
      <div class="mb-2 flex justify-end empty:hidden">
        <GoalMembraneSelect state={project} />
      </div>
      <Show when={error()}>
        <p class="mb-2 text-xs" style={{ color: 'var(--c-error)' }}>
          Couldn't load goals.
        </p>
      </Show>
      <Show when={loaded() && !error() && records().length === 0}>
        <p class="text-xs" style={{ color: 'var(--c-text-muted)' }}>
          Nothing yet.
        </p>
      </Show>
      <For each={groups()}>
        {(g) => (
          <section class="mb-3">
            <h4
              class="sticky top-0 z-10 py-1 text-[10px] font-semibold tracking-wide uppercase"
              style={{ color: 'var(--c-text-muted)', background: 'var(--c-bg)' }}
            >
              {g.label}
            </h4>
            <For each={g.entries}>
              {({ r }) => (
                <button
                  type="button"
                  class="flex min-h-11 w-full min-w-0 cursor-pointer items-start gap-2 rounded border-none bg-transparent px-1 py-1 text-left text-xs"
                  style={{ color: 'var(--c-text)' }}
                  aria-expanded={open() === r.id}
                  onClick={() => setOpen(open() === r.id ? null : r.id)}
                  data-testid="goal-record"
                >
                  <span
                    class="w-8 shrink-0 text-right text-[10px] tabular-nums"
                    style={{ color: 'var(--c-text-muted)' }}
                  >
                    {formatRelative(r.assessedAt, now())}
                  </span>
                  <span class="flex min-w-0 flex-1 flex-col">
                    <span class="break-words">
                      <span class="font-semibold">{r.title}</span>{' '}
                      <span style={{ color: STATUS_COLOR[r.status] }} data-testid="goal-record-state">
                        {recordWords(r)}
                      </span>
                    </span>
                    <Show when={r.stateLine}>
                      <span class="break-words" style={{ color: 'var(--c-text-muted)' }}>
                        {r.stateLine}
                      </span>
                    </Show>
                    <Show when={open() === r.id}>
                      <Evidence r={r} />
                    </Show>
                  </span>
                </button>
              )}
            </For>
          </section>
        )}
      </For>
      <Show when={more()}>
        <button
          type="button"
          class="mt-1 min-h-9 w-full rounded border text-xs"
          style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text-muted)' }}
          disabled={loading()}
          onClick={() => void older()}
          data-testid="goals-older"
        >
          Load older
        </button>
      </Show>
    </div>
  )
}

export default GoalsTimeline
