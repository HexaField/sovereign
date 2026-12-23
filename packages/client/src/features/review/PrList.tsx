// The thread's PRs as a few live pieces of work: groups by what each PR waits on (Needs you, Waiting, In progress,
// Done, and Parked behind a count) inside a time horizon (chosen in the header row: HorizonSelect). A row is two
// lines: number, title and CI, then the branch, how far it is from its base, its labels, what is uncommitted and
// the Review button. PRs built on one another
// are one row, "Stack of N", that opens as a list of its own. A click on a PR chooses it (the graph draws its branch);
// Review opens the Forge review of it.

import { For, Show, type Component } from 'solid-js'
import type { ReviewPr, ReviewRepo } from './api.js'
import {
  aheadBehind,
  CI_COLOR,
  CI_LABEL,
  HORIZONS,
  isStack,
  STATE_COLOR,
  type Horizon,
  type ItemGroup,
  type ListItem
} from './review-model.js'

const muted = { color: 'var(--c-text-muted)' }

const PrRow: Component<{
  item: ListItem
  chosen: Set<string>
  /** Name the repo: the thread has more than one */
  withRepo: boolean
  onChoose: (pr: ReviewPr) => void
  onReview: (repo: ReviewRepo, pr: ReviewPr) => void
  onOpenStack: (item: ListItem) => void
}> = (props) => {
  const root = () => props.item.prs[0]
  return (
    <Show
      when={!isStack(props.item)}
      fallback={
        <button
          type="button"
          class="flex w-full min-w-0 cursor-pointer items-center gap-1.5 border-l-2 border-none bg-transparent px-3 py-1.5 text-left text-xs"
          style={{ 'border-color': 'transparent' }}
          data-stack={props.item.key}
          onClick={() => props.onOpenStack(props.item)}
        >
          <span class="min-w-0 flex-1 truncate" style={{ color: 'var(--c-text)' }}>
            {root().title}
          </span>
          <span class="shrink-0 rounded-full border border-[var(--c-border)] px-1.5 text-[11px]" style={muted}>
            Stack of {props.item.prs.length}
          </span>
          <span class="shrink-0" style={muted} aria-hidden="true">
            ›
          </span>
        </button>
      }
    >
      {(() => {
        const pr = root()
        return (
          <div
            class="flex flex-col gap-0.5 border-l-2 px-3 py-1.5 text-xs"
            classList={{ 'bg-[var(--c-bg-raised)]': props.chosen.has(pr.taskId) }}
            style={{ 'border-color': props.chosen.has(pr.taskId) ? 'var(--c-accent)' : 'transparent' }}
            data-pr={pr.number}
          >
            <button
              type="button"
              class="flex min-w-0 cursor-pointer items-center gap-1.5 border-none bg-transparent p-0 text-left"
              onClick={() => props.onChoose(pr)}
              aria-pressed={props.chosen.has(pr.taskId)}
            >
              <span class="shrink-0 font-semibold" style={{ color: STATE_COLOR[pr.state] }} title={pr.state}>
                #{pr.number}
              </span>
              <span class="min-w-0 flex-1 truncate" style={{ color: 'var(--c-text)' }}>
                {pr.title}
              </span>
              <Show when={pr.checks && CI_COLOR[pr.checks]}>
                <span
                  class="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: CI_COLOR[pr.checks!] }}
                  title={CI_LABEL[pr.checks!]}
                  data-ci={pr.checks}
                />
              </Show>
            </button>
            <div class="flex min-w-0 items-center gap-x-2" style={muted}>
              <Show when={props.withRepo}>
                <span class="shrink-0">{props.item.repo.repo}</span>
              </Show>
              <code class="min-w-0 truncate" title={pr.head ?? undefined}>
                {pr.head ?? 'branch unknown'}
              </code>
              <Show when={aheadBehind(pr.branch)}>
                <span class="shrink-0" title="Ahead of and behind the base">
                  {aheadBehind(pr.branch)}
                </span>
              </Show>
              <Show when={pr.mergeable === false}>
                <span class="shrink-0" style={{ color: 'var(--c-danger, #f85149)' }}>
                  Conflicts
                </span>
              </Show>
              <Show when={pr.reviewState === 'changes_requested'}>
                <span class="shrink-0" style={{ color: 'var(--c-danger, #f85149)' }}>
                  Changes requested
                </span>
              </Show>
              <span class="min-w-0 flex-1" />
              <Show when={pr.worktree && pr.worktree.uncommitted > 0}>
                <span
                  class="shrink-0"
                  style={{ color: 'var(--c-warning, #d29922)' }}
                  title="Files with uncommitted changes"
                >
                  {pr.worktree!.uncommitted} uncommitted
                </span>
              </Show>
              <button
                type="button"
                class="shrink-0 cursor-pointer rounded border px-2 py-0.5 text-[11px] hover:opacity-80"
                style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'var(--c-bg)' }}
                onClick={() => props.onReview(props.item.repo, pr)}
              >
                Review
              </button>
            </div>
          </div>
        )
      })()}
    </Show>
  )
}

export const PrList: Component<{
  groups: ItemGroup[]
  /** More than one repo: rows name theirs */
  withRepo: boolean
  chosen: Set<string>
  horizon: Horizon
  onHorizon: (h: Horizon) => void
  /** PRs the horizon leaves out */
  hidden: number
  parkedOpen: boolean
  onParkedOpen: (open: boolean) => void
  onChoose: (pr: ReviewPr) => void
  onReview: (repo: ReviewRepo, pr: ReviewPr) => void
  onOpenStack: (item: ListItem) => void
  /** An opened stack: its title and the way back; the phone's header carries the back control itself */
  stack?: { title: string; onBack: () => void; backInHeader: boolean }
}> = (props) => {
  const label = () => HORIZONS.find((h) => h.id === props.horizon)!.label.toLowerCase()
  const row = (item: ListItem) => (
    <PrRow
      item={item}
      chosen={props.chosen}
      withRepo={props.withRepo}
      onChoose={props.onChoose}
      onReview={props.onReview}
      onOpenStack={props.onOpenStack}
    />
  )
  return (
    <div class="text-xs" data-testid="review-prs">
      <Show when={props.stack && !props.stack.backInHeader}>
        <div
          class="sticky top-0 z-10 flex flex-col gap-1 px-3 py-2"
          style={{ background: 'var(--c-bg)', 'border-bottom': '1px solid var(--c-border)' }}
        >
          <Show when={props.stack}>
            <button
              type="button"
              class="flex min-w-0 cursor-pointer items-center gap-1 border-none bg-transparent p-0 text-left text-xs"
              style={{ color: 'var(--c-text)' }}
              onClick={() => props.stack!.onBack()}
              data-testid="review-stack-back"
              aria-label="Back to all PRs"
            >
              <span aria-hidden="true">‹</span>
              <span class="min-w-0 flex-1 truncate font-semibold">{props.stack!.title}</span>
            </button>
          </Show>
        </div>
      </Show>
      <Show when={!props.stack && props.hidden > 0}>
        <button
          type="button"
          class="w-full cursor-pointer border-none bg-transparent px-3 py-1.5 text-left text-[11px]"
          style={muted}
          data-testid="review-hidden"
          onClick={() => props.onHorizon('all')}
        >
          {props.hidden} {props.hidden === 1 ? 'PR is' : 'PRs are'} outside {label()}. Show all
        </button>
      </Show>
      <Show when={!props.groups.length}>
        <p class="px-3 py-3" style={muted} data-testid="review-nothing">
          {props.stack ? 'Nothing in this stack.' : `Nothing ${props.horizon === 'today' ? 'today' : `in ${label()}`}.`}
        </p>
      </Show>
      <For each={props.groups}>
        {(group) => (
          <section class="mb-1" data-group={group.id}>
            <Show
              when={group.id === 'parked'}
              fallback={
                <h3 class="truncate px-3 pt-2 pb-1 text-[10px] font-semibold tracking-wider uppercase" style={muted}>
                  {group.label}
                </h3>
              }
            >
              <button
                type="button"
                class="flex w-full cursor-pointer items-center gap-1 border-none bg-transparent px-3 pt-2 pb-1 text-left text-[10px] font-semibold tracking-wider uppercase"
                style={muted}
                aria-expanded={props.parkedOpen}
                data-testid="review-parked"
                onClick={() => props.onParkedOpen(!props.parkedOpen)}
              >
                <span aria-hidden="true">{props.parkedOpen ? '▾' : '▸'}</span>
                <span>
                  {group.label} · {group.items.reduce((n, i) => n + i.prs.length, 0)}
                </span>
              </button>
            </Show>
            <Show when={group.id !== 'parked' || props.parkedOpen}>
              <For each={group.items}>{row}</For>
            </Show>
          </section>
        )}
      </For>
    </div>
  )
}
