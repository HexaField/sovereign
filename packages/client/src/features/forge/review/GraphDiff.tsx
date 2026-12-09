// The Graph diff tab of a change card: the review steps on the left, the changed
// symbols as a graph, and the text diff of what was picked on the right.

import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  Show,
  Switch,
  type Component
} from 'solid-js'
import type { ChangeStructure } from '@sovereign/graphcoder-core/contract'
import type { WorkNodeStructure } from '@sovereign/core/forge'
import { processMarkdown } from '../../../lib/markdown.js'
import { DiffPane } from './DiffPane.js'
import { GraphView } from './GraphView.js'
import { layoutGraph, type GraphLayout } from './graph-layout.js'
import type { ReviewData } from './review-data.js'
import {
  bindingStatus,
  statusCounts,
  stepBlocks,
  visibleGraph,
  graphNotice,
  type PaneTarget,
  type ReviewStep,
  type VisibleGraph
} from './review-model.js'

const muted = { color: 'var(--c-text-muted)' }

export interface GraphDiffProps {
  data: ReviewData
  /** The node's own structure: absent for a change Sovereign computes none for */
  node: WorkNodeStructure | undefined
  /** The selected step's id ('' = all changes); held by the card, so it stays across tabs */
  step: string
  onStep: (id: string) => void
  /** The PR's page on the forge */
  url?: string
  /** Phone layout: the steps sit above the graph */
  narrow?: boolean
}

export const GraphDiff: Component<GraphDiffProps> = (props) => {
  const structure = createMemo<ChangeStructure | undefined>(() => {
    const s = props.data.structure()
    return s?.state === 'ready' ? s.structure : undefined
  })
  const unavailable = (): string => graphNotice(props.node, props.data.structure())

  return (
    <Switch
      fallback={
        <div class="p-4 text-xs" style={muted}>
          Loading…
        </div>
      }
    >
      <Match when={unavailable()}>
        {(text) => (
          <div class="p-4 text-xs" style={muted}>
            {text()}
          </div>
        )}
      </Match>
      <Match when={structure()}>{(s) => <Loaded {...props} structure={s()} />}</Match>
    </Switch>
  )
}

const Loaded: Component<GraphDiffProps & { structure: ChangeStructure }> = (props) => {
  const [tests, setTests] = createSignal(false)

  // ── Steps ──
  const review = createMemo(() => {
    const r = props.data.changeMap()
    return r?.state === 'ready' ? r.review : undefined
  })
  /** No change map is to come: the description is empty or unreadable, or reading it gave an answer */
  const mapSettled = (): boolean => {
    const body = props.data.body()
    if (body?.state === 'failed' || (body?.state === 'ready' && !body.body.trim())) return true
    return props.data.changeMap() !== undefined
  }
  // Not before then: every unit would show as an other change while the change map loads.
  const blocks = createMemo(() => (mapSettled() ? stepBlocks(review() ?? null, props.structure.units) : []))
  const steps = createMemo(() => blocks().flatMap((b) => b.steps))
  const step = createMemo(() => steps().find((s) => s.id === props.step))
  const status = createMemo(() => (review() ? bindingStatus(review()!) : undefined))
  /** Why there are no steps, when there is something to say */
  const noSteps = (): string => {
    const body = props.data.body()
    if (body?.state === 'failed') return body.error
    if (body?.state === 'ready' && !body.body.trim()) return 'No description.'
    const r = props.data.changeMap()
    if (r?.state === 'failed') return r.error
    return r ? '' : 'Loading the steps…'
  }

  // ── Diff pane ──
  const [pane, setPane] = createSignal<PaneTarget | null>(props.step ? { kind: 'step' } : null)
  const target = createMemo<PaneTarget | null>(() => {
    const p = pane()
    if (p?.kind === 'step') return step() ? p : null
    if (p?.kind === 'symbol') return props.structure.graph.symbols.some((s) => s.id === p.id) ? p : null
    return p
  })
  createEffect(() => {
    if (target()) props.data.needPatch()
  })
  const selectStep = (id: string): void => {
    props.onStep(id)
    setPane(id ? { kind: 'step' } : null)
  }

  // ── Graph ──
  const visible = createMemo<VisibleGraph>(() =>
    visibleGraph(props.structure.graph, { tests: tests(), units: step() ? new Set(step()!.units) : null })
  )
  const [laid] = createResource(visible, async (g): Promise<{ layout?: GraphLayout; error?: string }> => {
    try {
      return { layout: await layoutGraph(g) }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  })
  // The last layout stays while the next one is computed.
  const result = () => (laid.state === 'ready' || laid.state === 'refreshing' ? laid.latest : undefined)
  const counts = createMemo(() => statusCounts(props.structure.graph, tests()))
  const emptyText = (): string => {
    if (step()) return 'No symbols in this step.'
    const hidden = !tests() && props.structure.graph.symbols.some((s) => s.test)
    return `No changed symbols.${hidden ? ' Turn on Tests to see the test code.' : ''}`
  }

  // ── Step list keys ──
  let list!: HTMLDivElement
  const onListKey = (e: KeyboardEvent): void => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    e.stopPropagation()
    const ids = ['', ...steps().map((s) => s.id)]
    const at = Math.max(0, ids.indexOf(step()?.id ?? ''))
    const next = ids[Math.min(ids.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))]
    selectStep(next)
    list.querySelector<HTMLElement>(`[data-step="${next}"]`)?.focus()
  }
  const Row: Component<{ id: string; level: ReviewStep['level'] | 'all'; text: string; count: number }> = (p) => {
    const selected = () => (step()?.id ?? '') === p.id
    return (
      <div
        role="option"
        tabIndex={selected() ? 0 : -1}
        aria-selected={selected()}
        class={`gx-step gx-step-${p.level}`}
        onClick={() => selectStep(p.id)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return
          e.preventDefault()
          selectStep(p.id)
        }}
        data-step={p.id}
      >
        <div class="gx-step-text review-md" innerHTML={processMarkdown(p.text)} />
        <span class="gx-step-count" title="Units of code">
          {p.count}
        </span>
      </div>
    )
  }

  return (
    <div class="flex min-h-0 flex-1" classList={{ 'flex-col gx-narrow': props.narrow }} data-testid="graph-diff">
      <div class="gx-steps" classList={{ 'gx-steps-narrow': props.narrow }} data-testid="graph-diff-steps">
        <Show when={status()}>
          {(s) => (
            <Show when={s().problems.length} fallback={<div class={`gx-status gx-status-${s().tone}`}>{s().text}</div>}>
              <details class={`gx-status gx-status-${s().tone}`}>
                <summary class="cursor-pointer">{s().text}</summary>
                <ul class="mt-1 list-disc pl-4">
                  <For each={s().problems}>{(p) => <li>{p}</li>}</For>
                </ul>
              </details>
            </Show>
          )}
        </Show>
        <div role="listbox" aria-label="Review steps" ref={list} onKeyDown={onListKey}>
          <Row id="" level="all" text="All changes" count={props.structure.units.length} />
          <For each={blocks()}>
            {(block) => (
              <>
                <div class="gx-heading">{block.heading}</div>
                <For each={block.steps}>
                  {(s) => <Row id={s.id} level={s.level} text={s.text} count={s.units.length} />}
                </For>
              </>
            )}
          </For>
        </div>
        <Show when={noSteps()}>
          {(text) => (
            <div class="px-3 py-2" style={muted}>
              {text()}
            </div>
          )}
        </Show>
      </div>

      <div class="flex min-h-0 min-w-0 flex-1 flex-col">
        <div class="gx-legend">
          <For each={['added', 'changed', 'moved', 'removed', 'unchanged'] as const}>
            {(st) => (
              <span class={`gx-key gx-st-${st}`}>
                {st === 'unchanged' ? '' : `${counts()[st]} `}
                {st}
              </span>
            )}
          </For>
          <span class="gx-key gx-st-container">container</span>
          <span>
            links: <b class="text-[#16a34a]">added</b>, <b class="text-[#dc2626]">removed</b>, kept · dotted: uses a
            type
          </span>
          <span class="flex-1" />
          <button
            class="gx-toggle"
            aria-pressed={tests()}
            onClick={() => setTests(!tests())}
            title="Show test code"
            data-testid="graph-diff-tests"
          >
            Tests
          </button>
        </div>
        <div class="gx-wrap">
          <div class="gx-canvas">
            <Switch>
              <Match when={result()?.error}>
                {(e) => <div class="gx-note">Could not lay out the graph: {e()}</div>}
              </Match>
              <Match when={!visible().symbols.length}>
                <div class="gx-note">{emptyText()}</div>
              </Match>
              <Match when={result()?.layout}>
                {(layout) => (
                  <GraphView
                    layout={layout()}
                    picked={target()}
                    onPick={(t) => setPane(t ?? (step() ? { kind: 'step' } : null))}
                  />
                )}
              </Match>
              <Match when={!result()}>
                <div class="gx-note">Laying out {visible().symbols.length} symbols…</div>
              </Match>
            </Switch>
          </div>
          <Show when={target()}>
            {(t) => (
              <div class="gx-pane-box">
                <DiffPane
                  target={t()}
                  structure={props.structure}
                  step={step()}
                  patch={props.data.patch()}
                  url={props.url}
                  onClose={() => setPane(null)}
                />
              </div>
            )}
          </Show>
        </div>
      </div>
    </div>
  )
}

export default GraphDiff
