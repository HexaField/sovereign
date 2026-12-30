// The thread's PRs and issues as a few live pieces of work, inside a time horizon and in the sort chosen in the header
// row (HorizonSelect). By priority: groups by next action (Needs you, Ready, Waiting, In progress, then Parked and Done
// folded behind a count), and PRs built on one another as one row, "Stack of N", that opens as a list of its own. By
// latest activity or latest by us: one list in that order, Done folded at its end. A row speaks the Forge's words: the
// number in its state colour, the title and the state word, then the repo, branch, how far it is from its base, CI,
// review, conflicts, comments and what is uncommitted, the status line the agent wrote, and when it last moved. A click
// selects the item: its Forge card opens in the detail pane.

import { For, Show, type Component } from 'solid-js'
import { STATE_COLORS } from '../forge/state-words.js'
import { REVIEW_COLORS, REVIEW_GLYPHS } from '../forge/style.js'
import type { WorkItem, WorkRepo } from './api.js'
import {
  aheadBehind,
  ago,
  CI_COLOR,
  CI_LABEL,
  FOLDED_GROUPS,
  HORIZONS,
  isStack,
  STATE_COLOR,
  stateWord,
  type Horizon,
  type ItemGroup,
  type ListItem
} from './work-model.js'

const muted = { color: 'var(--c-text-muted)' }

/** The review verdicts in the Forge's review vocabulary, for its colours and glyphs. */
const REVIEW = {
  approved: { state: 'approved', label: 'Approved' },
  changes_requested: { state: 'changes_requested', label: 'Changes requested' },
  pending: { state: 'requested', label: 'Review needed' }
} as const

const ItemRow: Component<{
  item: ListItem
  selected: string | null
  /** Name the repo: the thread has more than one */
  withRepo: boolean
  now: number
  onSelect: (repo: WorkRepo, pr: WorkItem) => void
}> = (props) => {
  const pr = () => props.item.prs[0]
  const on = () => props.selected === pr().taskId
  const word = () => stateWord(pr())
  const ci = () => (pr().checks && CI_COLOR[pr().checks!] ? pr().checks! : null)
  const review = () => (pr().reviewState ? REVIEW[pr().reviewState!] : null)
  const updated = () => ago(pr().updatedAt, props.now)
  const mine = () => ago(pr().ownActivityAt, props.now)
  const done = () => props.item.group === 'done'
  return (
    <button
      type="button"
      class="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 border-l-2 border-none bg-transparent px-3 py-1.5 text-left text-xs"
      classList={{ 'bg-[var(--c-bg-raised)]': on() }}
      style={{
        'border-left': `2px solid ${on() ? 'var(--c-accent)' : 'transparent'}`,
        color: 'var(--c-text)',
        opacity: done() ? 0.75 : 1
      }}
      aria-pressed={on()}
      title="Open its Forge card"
      data-pr={pr().number}
      data-task={pr().taskId}
      data-kind={pr().kind}
      data-group={props.item.group}
      onClick={() => props.onSelect(props.item.repo, pr())}
    >
      <span class="flex w-full min-w-0 items-center gap-1.5">
        <span class="shrink-0 font-semibold" style={{ color: STATE_COLOR[pr().state] }} title={pr().state}>
          #{pr().number}
        </span>
        <span class="min-w-0 flex-1 truncate">{pr().title}</span>
        <Show when={ci()}>
          <span
            class="h-2 w-2 shrink-0 rounded-full"
            style={{ background: CI_COLOR[ci()!] }}
            title={CI_LABEL[ci()!]}
            data-ci={ci()}
          />
        </Show>
        <span class="shrink-0" style={{ color: STATE_COLORS[word()] }} data-testid="work-item-state">
          {word()}
        </span>
      </span>
      <span class="flex w-full min-w-0 flex-wrap items-center gap-x-2" style={muted}>
        <Show when={props.withRepo}>
          <span class="shrink-0">{props.item.repo.repo}</span>
        </Show>
        <Show
          when={pr().kind === 'issue'}
          fallback={
            <code class="max-w-full min-w-0 truncate" title={pr().head ?? undefined}>
              {pr().head ?? 'branch unknown'}
            </code>
          }
        >
          <span class="shrink-0">Issue</span>
        </Show>
        <Show when={aheadBehind(pr().branch)}>
          <span class="shrink-0" title="Ahead of and behind the base">
            {aheadBehind(pr().branch)}
          </span>
        </Show>
        <Show when={ci()}>
          <span class="shrink-0" data-testid="work-item-ci">
            {CI_LABEL[ci()!]}
          </span>
        </Show>
        <Show when={review()}>
          {(r) => (
            <span class="shrink-0" style={{ color: REVIEW_COLORS[r().state] }} data-testid="work-item-review">
              {REVIEW_GLYPHS[r().state]} {r().label}
            </span>
          )}
        </Show>
        <Show when={pr().mergeable === false}>
          <span class="shrink-0" style={{ color: 'var(--c-danger, #f85149)' }}>
            Conflicts
          </span>
        </Show>
        <Show when={(pr().comments ?? 0) > 0}>
          <span class="shrink-0">
            {pr().comments} comment{pr().comments === 1 ? '' : 's'}
          </span>
        </Show>
        <Show when={pr().worktree && pr().worktree!.uncommitted > 0}>
          <span class="shrink-0" style={{ color: 'var(--c-warning, #d29922)' }} title="Files with uncommitted changes">
            {pr().worktree!.uncommitted} uncommitted
          </span>
        </Show>
      </span>
      <Show when={pr().transientState}>
        <span class="w-full truncate italic" data-testid="work-item-status">
          {pr().transientState}
        </span>
      </Show>
      <Show when={updated() || mine()}>
        <span style={muted} data-testid="work-item-times">
          <Show when={updated()}>Updated {updated()}</Show>
          <Show when={updated() && mine()}> · </Show>
          <Show when={mine()}>You {mine()}</Show>
        </span>
      </Show>
    </button>
  )
}

const StackRow: Component<{ item: ListItem; onOpenStack: (item: ListItem) => void }> = (props) => (
  <button
    type="button"
    class="flex w-full min-w-0 cursor-pointer items-center gap-1.5 border-l-2 border-none bg-transparent px-3 py-1.5 text-left text-xs"
    style={{ 'border-color': 'transparent' }}
    data-stack={props.item.key}
    data-group={props.item.group}
    onClick={() => props.onOpenStack(props.item)}
  >
    <span class="min-w-0 flex-1 truncate" style={{ color: 'var(--c-text)' }}>
      {props.item.prs[0].title}
    </span>
    <span class="shrink-0 rounded-full border border-[var(--c-border)] px-1.5 text-[11px]" style={muted}>
      Stack of {props.item.prs.length}
    </span>
    <span class="shrink-0" style={muted} aria-hidden="true">
      ›
    </span>
  </button>
)

export const PrList: Component<{
  groups: ItemGroup[]
  /** More than one repo: rows name theirs */
  withRepo: boolean
  /** The task id of the item whose card is open */
  selected: string | null
  now: number
  horizon: Horizon
  onHorizon: (h: Horizon) => void
  /** Items the horizon leaves out */
  hidden: number
  groupOpen: (group: string) => boolean
  onGroupOpen: (group: string, open: boolean) => void
  onSelect: (repo: WorkRepo, pr: WorkItem) => void
  onOpenStack: (item: ListItem) => void
  /** An opened stack: its title and the way back; the phone's header carries the back control itself */
  stack?: { title: string; onBack: () => void; backInHeader: boolean }
}> = (props) => {
  const label = () => HORIZONS.find((h) => h.id === props.horizon)!.label.toLowerCase()
  const row = (item: ListItem) => (
    <Show
      when={isStack(item)}
      fallback={
        <ItemRow
          item={item}
          selected={props.selected}
          withRepo={props.withRepo}
          now={props.now}
          onSelect={props.onSelect}
        />
      }
    >
      <StackRow item={item} onOpenStack={props.onOpenStack} />
    </Show>
  )
  return (
    <div class="text-xs" data-testid="work-prs">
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
              data-testid="work-stack-back"
              aria-label="Back to all items"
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
          data-testid="work-hidden"
          onClick={() => props.onHorizon('all')}
        >
          {props.hidden} {props.hidden === 1 ? 'item is' : 'items are'} outside {label()}. Show all
        </button>
      </Show>
      <Show when={!props.groups.length}>
        <p class="px-3 py-3" style={muted} data-testid="work-nothing">
          {props.stack ? 'Nothing in this stack.' : `Nothing ${props.horizon === 'today' ? 'today' : `in ${label()}`}.`}
        </p>
      </Show>
      <For each={props.groups}>
        {(group) => {
          let section: HTMLElement | undefined
          const toggle = (): void => {
            const open = !props.groupOpen(group.id)
            props.onGroupOpen(group.id, open)
            // The opened rows can land below the fold (Done at the end of a phone's list): once they render, scroll
            // the group into the list's view. `nearest` leaves a group already in view alone and puts a group taller
            // than the list at its top.
            if (open) queueMicrotask(() => section?.scrollIntoView?.({ block: 'nearest' }))
          }
          return (
            <section class="mb-1" data-group={group.id} ref={section}>
              <Show
                when={FOLDED_GROUPS.has(group.id)}
                fallback={
                  <Show when={group.label}>
                    <h3
                      class="truncate px-3 pt-2 pb-1 text-[10px] font-semibold tracking-wider uppercase"
                      style={muted}
                    >
                      {group.label}
                    </h3>
                  </Show>
                }
              >
                <button
                  type="button"
                  class="flex w-full cursor-pointer items-center gap-1 border-none bg-transparent px-3 pt-2 pb-1 text-left text-[10px] font-semibold tracking-wider uppercase"
                  style={muted}
                  aria-expanded={props.groupOpen(group.id)}
                  data-testid={`work-fold-${group.id}`}
                  onClick={toggle}
                >
                  <span aria-hidden="true">{props.groupOpen(group.id) ? '▾' : '▸'}</span>
                  <span>
                    {group.label} · {group.items.reduce((n, i) => n + i.prs.length, 0)}
                  </span>
                </button>
              </Show>
              <Show when={props.groupOpen(group.id)}>
                <For each={group.items}>{row}</For>
              </Show>
            </section>
          )
        }}
      </For>
    </div>
  )
}
