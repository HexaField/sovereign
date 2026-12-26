// The drill-down (plan §5.3). Sections in this order: Intention, Where it stands, Remaining, Blocked by,
// Open questions, Drift, Sub-goals. A section with nothing to say is left out. There is no Evidence section: the
// script's evidence is the open leaves, the blocked leaves and the decisions, which the sections above already list.
// There is no activity section: the Timeline's Goals setting holds the history. The drift claim is text only.

import { For, Show, type Component, type JSX } from 'solid-js'
import { setActiveAgentTab, setActiveView } from '../nav/store.js'
import { switchThread } from '../threads/store.js'
import { StatusChip } from './GoalCard.js'
import { SOURCE_LABEL, type Goal } from './goal-model.js'

const Section: Component<{ title: string; id: string; children: JSX.Element }> = (props) => (
  <section class="flex flex-col gap-1" data-testid={`goal-section-${props.id}`}>
    <h4 class="text-[11px] font-semibold tracking-wide uppercase" style={{ color: 'var(--c-text-muted)' }}>
      {props.title}
    </h4>
    {props.children}
  </section>
)

const List: Component<{ items: string[] }> = (props) => (
  <ul class="m-0 flex list-disc flex-col gap-1 pl-4 text-xs">
    <For each={props.items}>{(t) => <li class="break-words">{t}</li>}</For>
  </ul>
)

/** Opens where the intention is written. A project's notes have no place to open. */
function openSource(g: Goal): { label: string; run: () => void } | undefined {
  const source = g.intention?.source
  if (!source) return undefined
  if (source.kind === 'thread')
    return {
      label: 'Open thread',
      run: () => {
        setActiveView('workspace')
        switchThread(source.ref)
      }
    }
  if (source.kind === 'stream' || source.kind === 'plan')
    return { label: 'Open in Forge', run: () => setActiveAgentTab('forge') }
  return undefined
}

const GoalDetail: Component<{ goal: Goal; subGoals: Goal[]; onOpenGoal: (id: string) => void }> = (props) => {
  const a = () => props.goal.assessment
  const drift = () => (a()?.drift && a()!.drift!.level !== 'none' ? a()!.drift : undefined)
  const link = () => openSource(props.goal)
  return (
    <div class="flex min-w-0 flex-col gap-4 p-4 text-xs" data-testid="goal-detail">
      <div class="flex min-w-0 items-start justify-between gap-2">
        <h3 class="m-0 min-w-0 text-sm font-semibold break-words" style={{ color: 'var(--c-text-heading)' }}>
          {props.goal.title}
        </h3>
        <StatusChip status={props.goal.status} />
      </div>

      <Section title="Intention" id="intention">
        <Show
          when={props.goal.intention}
          fallback={
            <p class="m-0" style={{ color: 'var(--c-text-muted)' }}>
              Nothing written yet.
            </p>
          }
        >
          {(i) => (
            <>
              <p class="m-0 break-words whitespace-pre-wrap">{i().text}</p>
              <p class="m-0 flex flex-wrap items-center gap-x-2 text-[11px]" style={{ color: 'var(--c-text-muted)' }}>
                <span>{SOURCE_LABEL[i().source.kind](i().source.ref)}</span>
                <Show when={link()}>
                  {(l) => (
                    <button
                      type="button"
                      class="min-h-8 cursor-pointer border-none bg-transparent px-0 text-[11px]"
                      style={{ color: 'var(--c-accent)' }}
                      onClick={() => l().run()}
                      data-testid="goal-source-link"
                    >
                      {l().label}
                    </button>
                  )}
                </Show>
              </p>
            </>
          )}
        </Show>
      </Section>

      <Section title="Where it stands" id="stands">
        <p
          class="m-0 break-words whitespace-pre-wrap"
          style={{ color: a()?.stateText ? undefined : 'var(--c-text-muted)' }}
        >
          {a()?.stateText || 'No summary yet.'}
        </p>
      </Section>

      <Show when={props.goal.remaining.length}>
        <Section title="Remaining" id="remaining">
          <List items={props.goal.remaining} />
        </Section>
      </Show>

      <Show when={props.goal.blockers.length}>
        <Section title="Blocked by" id="blockers">
          <List items={props.goal.blockers.map((b) => b.text)} />
        </Section>
      </Show>

      <Show when={props.goal.openQuestions.length}>
        <Section title="Open questions" id="questions">
          <List items={props.goal.openQuestions.map((q) => q.text)} />
        </Section>
      </Show>

      <Show when={drift()}>
        {(d) => (
          <Section title="Drift" id="drift">
            <p class="m-0 break-words">{d().text}</p>
          </Section>
        )}
      </Show>

      <Show when={props.subGoals.length}>
        <Section title="Sub-goals" id="subgoals">
          <For each={props.subGoals}>
            {(g) => (
              <button
                type="button"
                class="flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded border bg-transparent px-2 text-left text-xs"
                style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
                onClick={() => props.onOpenGoal(g.id)}
                data-testid="goal-subgoal"
              >
                <span class="min-w-0 break-words">{g.title}</span>
                <StatusChip status={g.status} />
              </button>
            )}
          </For>
        </Section>
      </Show>
    </div>
  )
}

export default GoalDetail
