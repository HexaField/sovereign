// The Graph diff tab of a change card: the review steps on the left, the changed
// symbols as a graph, and the text diff of what was picked on the right. On a
// wide screen the three panels resize and snap shut (panels.ts).

import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  Show,
  Switch,
  untrack,
  type Component
} from 'solid-js'
import type { ChangeStructure } from '@sovereign/graphcoder-core/contract'
import type { WorkNodeStructure } from '@sovereign/core/forge'
import { processMarkdown } from '../../../lib/markdown.js'
import { DiffPane } from './DiffPane.js'
import { GraphView } from './GraphView.js'
import { layoutGraph, type GraphLayout } from './graph-layout.js'
import { createPanels, createWidth, Divider, EdgeTab } from './PanelResize.js'
import { diffWidth, dragDiff, dragSteps, stepsWidth, DIVIDER_PX } from './panels.js'
import type { ReviewData } from './review-data.js'
import {
  bindingStatus,
  statusCounts,
  stepBlocks,
  visibleGraph,
  graphNotice,
  newerHeadNote,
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
  // The last ready structure of this PR stays on screen while a newer head computes, fails, or its cache read loads.
  // The card is reused for another PR, and its review data keeps the last answer, so each answer is tied to the PR
  // that was open when it arrived and shows only on that PR's card.
  const kept = createMemo<{ url: string | undefined; structure: ChangeStructure } | undefined>((was) => {
    const s = props.data.structure()
    // A resource whose source turns off re-reports its old value as ready: that is not a new answer.
    if (s?.state !== 'ready' || s.structure === was?.structure) return was
    return { url: untrack(() => props.url), structure: s.structure }
  })
  const structure = (): ChangeStructure | undefined => {
    const k = kept()
    return k && k.url === props.url ? k.structure : undefined
  }
  const unavailable = (): string => graphNotice(props.node, props.data.structure())
  const newer = (): string => {
    const shown = structure()
    return shown ? newerHeadNote(props.node, shown.head) : ''
  }

  return (
    <Switch
      fallback={
        <div class="p-4 text-xs" style={muted}>
          Loading…
        </div>
      }
    >
      <Match when={structure()}>
        {(s) => (
          <div class="flex min-h-0 flex-1 flex-col">
            <Show when={newer()}>
              {(text) => (
                <div
                  class="gx-newer shrink-0 border-b px-3 py-1"
                  style={muted}
                  role="status"
                  data-testid="graph-diff-newer"
                >
                  {text()}
                </div>
              )}
            </Show>
            <Loaded {...props} structure={s()} />
          </div>
        )}
      </Match>
      <Match when={unavailable()}>
        {(text) => (
          <div class="p-4 text-xs" style={muted}>
            {text()}
          </div>
        )}
      </Match>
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
    // A pick asks to see its diff: a diff pane that was shut comes back first, so it can scroll to the hunk.
    if (id && layout.saved().diff === 'ide') layout.set({ diff: 'split' })
    props.onStep(id)
    setPane(id ? { kind: 'step' } : null)
  }
  /** A click in the graph: the graph was in view, so it stays beside the diff. */
  const pickInGraph = (t: PaneTarget | null): void => {
    if (t && layout.saved().diff !== 'split') layout.set({ diff: 'split' })
    setPane(t ?? (step() ? { kind: 'step' } : null))
  }

  // ── Panel widths (wide layout) ──
  let root!: HTMLDivElement
  let wrap!: HTMLDivElement
  const layout = createPanels()
  const rootRoom = createWidth(() => root)
  const wrapRoom = createWidth(() => wrap)
  const stepsClosed = (): boolean => !props.narrow && layout.panels().stepsClosed
  /** Which of the graph and the diff pane show; both until there is a diff pane to size. */
  const diffState = () => (!props.narrow && target() ? layout.panels().diff : 'split')
  const dragStepList = (e: PointerEvent): void =>
    layout.drag(e, root, (from, at) =>
      dragSteps(from, at.clientX - root.getBoundingClientRect().left - DIVIDER_PX / 2, rootRoom())
    )
  const dragDiffPane = (e: PointerEvent): void =>
    layout.drag(e, wrap, (from, at) =>
      dragDiff(from, wrap.getBoundingClientRect().right - at.clientX - DIVIDER_PX / 2, wrapRoom())
    )
  const stepsStyle = () => {
    if (stepsClosed()) return { display: 'none' }
    return !props.narrow && rootRoom() ? { width: `${stepsWidth(layout.panels(), rootRoom())}px` } : {}
  }
  const paneStyle = () => {
    if (props.narrow) return {}
    if (diffState() === 'ide') return { display: 'none' }
    if (diffState() === 'chat') return { flex: '1 1 0' }
    return wrapRoom() ? { flex: `0 0 ${diffWidth(layout.panels(), wrapRoom())}px` } : {}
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
    <div
      class="relative flex min-h-0 flex-1"
      classList={{ 'flex-col gx-narrow': props.narrow }}
      ref={root}
      data-testid="graph-diff"
    >
      <div
        class="gx-steps"
        classList={{ 'gx-steps-narrow': props.narrow }}
        style={stepsStyle()}
        data-testid="graph-diff-steps"
      >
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

      <Show when={!props.narrow && (!layout.saved().stepsClosed || layout.dragging())}>
        <Divider name="steps" label="Resize the step list" active={layout.dragging()} onPointerDown={dragStepList} />
      </Show>
      <Show when={!props.narrow && layout.saved().stepsClosed && !layout.dragging()}>
        <EdgeTab
          name="steps"
          side="left"
          label="Show steps"
          onPointerDown={dragStepList}
          onClick={(e) => layout.press(e, { stepsClosed: false })}
        />
      </Show>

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
        <div class="gx-wrap" ref={wrap}>
          <div class="gx-canvas" style={diffState() === 'chat' ? { display: 'none' } : {}}>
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
                    onPick={pickInGraph}
                    patch={props.data.patch()}
                    needPatch={props.data.needPatch}
                  />
                )}
              </Match>
              <Match when={!result()}>
                <div class="gx-note">Laying out {visible().symbols.length} symbols…</div>
              </Match>
            </Switch>
          </div>
          <Show when={!props.narrow && target() && (layout.saved().diff === 'split' || layout.dragging())}>
            <Divider name="diff" label="Resize the diff pane" active={layout.dragging()} onPointerDown={dragDiffPane} />
          </Show>
          <Show when={target()}>
            {(t) => (
              <div class="gx-pane-box" style={paneStyle()}>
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
          <Show when={!props.narrow && target() && !layout.dragging() && layout.saved().diff === 'ide'}>
            <EdgeTab
              name="diff"
              side="right"
              label="Show diff"
              onPointerDown={dragDiffPane}
              onClick={(e) => layout.press(e, { diff: 'split' })}
            />
          </Show>
          <Show when={!props.narrow && target() && !layout.dragging() && layout.saved().diff === 'chat'}>
            <EdgeTab
              name="graph"
              side="left"
              label="Show graph"
              onPointerDown={dragDiffPane}
              onClick={(e) => layout.press(e, { diff: 'split' })}
            />
          </Show>
        </div>
      </div>
    </div>
  )
}

export default GraphDiff
