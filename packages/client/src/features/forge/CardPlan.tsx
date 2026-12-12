// The Plan section of a node card's Overview: where the node sits in the plan. Category, the node of the goal
// tree it is in, milestone (with where it comes from), sprint, concept page, label, what it depends on (with an add box
// that offers only what closes no loop) and what needs it.

import { createMemo, createSignal, For, Show, type Component, type JSX } from 'solid-js'
import type { ConceptTree, ForgeMilestone, WorkCategory, WorkEdge, WorkNode, WorkStream } from '@sovereign/core'
import type { ForgeApi } from './api.js'
import { categoryChoices, taskSection } from './card-model.js'
import { conceptChoices, conceptFromValue, conceptValue } from './concept-model.js'
import { dependencyCandidates, dependsOn, milestoneSource, neededBy, type DependencyItem } from './details-model.js'
import { EpicStatusSelect } from './EpicStatusSelect.js'
import { MilestoneField } from './MilestoneField.js'
import { nodeState, stateText } from './state-words.js'
import { sprintChoices } from './sprint-model.js'
import { placeOptions } from './tree-model.js'

export interface CardPlanProps {
  node: WorkNode
  nodesById: Map<string, WorkNode>
  edges: WorkEdge[]
  streams: WorkStream[]
  milestones: ForgeMilestone[]
  concepts: ConceptTree[]
  membrane: string
  api: Pick<
    ForgeApi,
    'place' | 'addDependency' | 'deleteEdge' | 'setCategory' | 'addMember' | 'removeMember' | 'setStreamStatus'
  >
  onFocus: (id: string) => void
  /** Something changed server-side: refetch. */
  onChanged: () => void
}

const field = { 'border-color': 'var(--c-border)', background: 'var(--c-bg)', color: 'var(--c-text)' }
const muted = { color: 'var(--c-text-muted)' }
const btn = 'rounded border px-2 py-0.5 text-xs transition-colors hover:opacity-80 disabled:opacity-40'

export const CardPlan: Component<CardPlanProps> = (props) => {
  const n = () => props.node
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const [query, setQuery] = createSignal('')

  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      props.onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  // ── Category (the user's choice beats the rules and rethink; null clears it) ──
  const category = createMemo(() => categoryChoices(n()))
  const setCategory = (c: WorkCategory | null) => run(() => props.api.setCategory(props.membrane, n().id, c))

  // ── In node: the one node of the goal tree it belongs to ('' takes it out) ──
  const task = createMemo(() => taskSection(n(), props.streams, props.edges, props.nodesById))
  const setOwner = (id: string) =>
    run(async () => {
      if (id) await props.api.addMember(id, n().id)
      // The server moves a PR or issue out of its old stream itself; other nodes may sit in several, so drop the rest.
      const moved = id && (n().kind === 'change' || n().kind === 'issue')
      if (!moved) for (const old of n().workstreams) if (old !== id) await props.api.removeMember(old, n().id)
    })

  const choices = createMemo(() => conceptChoices(props.concepts))
  const conceptNow = () => conceptValue(n())
  const known = () => !conceptNow() || conceptNow() === '#none' || choices().some((c) => c.value === conceptNow())
  const placedBy = () => (n().placeSource ? (n().placeSource === 'user' ? 'you' : 'rethink') : '')

  const commitLabel = (text: string): void => {
    const next = text.trim()
    if (next !== (n().label ?? '')) void run(() => props.api.place(props.membrane, n().id, { label: next || null }))
  }

  const nodes = createMemo(() => [...props.nodesById.values()])
  const offered = createMemo(() => dependencyCandidates(n().id, query(), nodes(), props.edges))
  const add = (target: WorkNode): void => {
    setQuery('')
    void run(() => props.api.addDependency(props.membrane, n().id, target.id))
  }

  const row = (label: string, content: JSX.Element) => (
    <>
      <dt class="pt-0.5" style={muted}>
        {label}
      </dt>
      {/* min-w-0: a long option wraps or shrinks instead of widening the card past its edge. */}
      <dd class="min-w-0">{content}</dd>
    </>
  )

  const list = (items: DependencyItem[], testid: string, removable: boolean) => (
    <Show when={items.length} fallback={<span style={muted}>None</span>}>
      <ul class="flex flex-col gap-0.5" data-testid={testid}>
        <For each={items}>
          {(d) => (
            <li class="flex items-center gap-1.5">
              <Show
                when={d.node}
                fallback={
                  <span class="min-w-0 flex-1 truncate" style={muted}>
                    {props.streams.find((s) => s.id === d.id)?.name ?? d.id}
                  </span>
                }
              >
                {(t) => (
                  <button
                    class="min-w-0 flex-1 truncate text-left hover:underline"
                    onClick={() => props.onFocus(t().id)}
                    title={t().title}
                    data-testid={`${testid}-open`}
                  >
                    {t().label || t().title}
                    <span style={muted}> · {stateText(nodeState(t()))}</span>
                  </button>
                )}
              </Show>
              <Show when={removable && d.removable}>
                <button
                  class="shrink-0 px-1"
                  style={muted}
                  disabled={busy()}
                  onClick={() => void run(() => props.api.deleteEdge(d.edge))}
                  title="Remove this prerequisite"
                  aria-label="Remove"
                  data-testid={`${testid}-remove`}
                >
                  ✕
                </button>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </Show>
  )

  return (
    <div class="flex flex-col" data-testid="forge-card-plan">
      <div class="mt-3 mb-1 text-[10px] font-semibold tracking-wider uppercase" style={muted}>
        Plan
      </div>
      <Show when={error()}>
        <div style={{ color: 'var(--c-error, #ef4444)' }} data-testid="forge-card-plan-error">
          {error()}
        </div>
      </Show>
      <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2" data-testid="forge-card-plan-grid">
        {row(
          'Category',
          <div class="flex flex-wrap items-center gap-1.5">
            <select
              class="max-w-full min-w-0 rounded border px-1 py-0.5 text-xs"
              style={field}
              value={category().value}
              disabled={busy()}
              onChange={(e) => e.currentTarget.value && void setCategory(e.currentTarget.value as WorkCategory)}
              data-testid="forge-card-category"
            >
              <Show when={!category().value}>
                <option value="">Uncategorised</option>
              </Show>
              <For each={category().options}>{(o) => <option value={o.value}>{o.label}</option>}</For>
            </select>
            <span style={muted}>{category().source}</span>
            <Show when={category().canClear}>
              <button
                class={btn}
                style={field}
                disabled={busy()}
                onClick={() => void setCategory(null)}
                title="Clear your choice: the rules or rethink decide again"
                data-testid="forge-card-category-clear"
              >
                Clear
              </button>
            </Show>
          </div>
        )}
        <Show when={task().options.length || task().owner}>
          {row(
            'In node',
            <div class="flex items-center gap-1" title="Move to… the one node of the goal tree this item belongs to">
              <select
                class="min-w-0 flex-1 rounded border px-1 py-0.5 text-xs"
                style={field}
                value={task().owner?.id ?? ''}
                disabled={busy()}
                onChange={(e) => void setOwner(e.currentTarget.value)}
                data-testid="forge-card-epic"
              >
                <option value="">{task().epic ? 'Top level (a goal)' : 'None'}</option>
                <Show when={task().owner && !task().options.some((s) => s.id === task().owner!.id)}>
                  <option value={task().owner!.id}>{task().owner!.name}</option>
                </Show>
                {/* A tree node (a plan's stream) moves under another node: never under its own subtree. */}
                <For each={placeOptions(props.streams, task().epic?.id)}>
                  {(o) => <option value={o.id}>{o.label}</option>}
                </For>
              </select>
              <Show when={task().owner && props.streams.find((s) => s.id === task().owner!.id)}>
                {(owner) => (
                  <EpicStatusSelect
                    status={owner().status}
                    disabled={busy()}
                    onChange={(s) => void run(() => props.api.setStreamStatus(props.membrane, owner().id, s))}
                  />
                )}
              </Show>
            </div>
          )}
        </Show>
        <Show when={props.milestones.length}>
          {row(
            'Milestone',
            <MilestoneField
              milestones={props.milestones}
              value={n().milestone?.id ?? ''}
              noneLabel="Not scheduled"
              noneDisabled={n().milestone?.source === 'stream'}
              source={n().milestone ? milestoneSource(n().milestone!, props.streams) : undefined}
              disabled={busy()}
              onSet={(m) => void run(() => props.api.place(props.membrane, n().id, { milestone: m }))}
              testid="forge-card-milestone"
            />
          )}
        </Show>
        {row(
          'Sprint',
          <select
            class="max-w-full min-w-0 rounded border px-1 py-0.5 text-xs"
            style={field}
            value={n().sprint ?? ''}
            disabled={busy()}
            onChange={(e) =>
              void run(() => props.api.place(props.membrane, n().id, { sprint: e.currentTarget.value || null }))
            }
            data-testid="forge-card-sprint"
          >
            <option value="">No sprint</option>
            <For each={sprintChoices(n().sprint, Date.now())}>{(s) => <option value={s.value}>{s.label}</option>}</For>
          </select>
        )}
        {row(
          'Concept',
          <div class="flex flex-wrap items-center gap-1.5">
            <select
              class="max-w-full min-w-0 rounded border px-1 py-0.5 text-xs"
              style={field}
              value={conceptNow()}
              disabled={busy()}
              onChange={(e) => {
                const concept = conceptFromValue(e.currentTarget.value, props.concepts)
                if (concept) void run(() => props.api.place(props.membrane, n().id, { concept }))
              }}
              data-testid="forge-card-concept"
            >
              <Show when={!conceptNow()}>
                <option value="">Not placed yet</option>
              </Show>
              <Show when={!known()}>
                <option value={conceptNow()}>{conceptNow()}</option>
              </Show>
              <For each={choices()}>{(c) => <option value={c.value}>{c.label}</option>}</For>
              <option value="#none">No page fits</option>
            </select>
            <Show when={placedBy() && (n().concept || n().label)}>
              <span style={muted}>set by {placedBy()}</span>
            </Show>
          </div>
        )}
        {row(
          'Label',
          <input
            class="w-full rounded border px-1.5 py-0.5 text-xs"
            style={field}
            value={n().label ?? ''}
            placeholder={n().title}
            maxLength={80}
            disabled={busy()}
            onBlur={(e) => commitLabel(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
            data-testid="forge-card-label"
          />
        )}
        {row('Depends on', list(dependsOn(n().id, props.edges, props.nodesById), 'forge-card-depends', true))}
        {row(
          '',
          <div class="relative">
            <input
              class="w-full rounded border px-1.5 py-0.5 text-xs"
              style={field}
              value={query()}
              placeholder="Add a prerequisite by name"
              onInput={(e) => setQuery(e.currentTarget.value)}
              data-testid="forge-card-depends-add"
            />
            <Show when={query().trim()}>
              <ul
                class="mt-1 flex flex-col rounded border"
                style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg)' }}
                data-testid="forge-card-depends-options"
              >
                <For
                  each={offered()}
                  fallback={
                    <li class="px-1.5 py-1" style={muted}>
                      Nothing to add
                    </li>
                  }
                >
                  {(c) => (
                    <li>
                      <button
                        class="block w-full truncate px-1.5 py-1 text-left hover:bg-[var(--c-hover-bg)]"
                        onClick={() => add(c)}
                        data-testid="forge-card-depends-option"
                      >
                        {c.label || c.title}
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </div>
        )}
        {row('Needed by', list(neededBy(n().id, props.edges, props.nodesById), 'forge-card-needed', false))}
      </dl>
    </div>
  )
}

export default CardPlan
