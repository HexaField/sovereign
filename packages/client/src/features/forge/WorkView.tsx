// The Work tab of a thread's panel: the PRs and issues the thread owns (one owner thread per item,
// @sovereign/tasks ownership.ts), sorted by priority, by the latest activity of anyone or by our own.
// Rows speak the Forge's vocabulary (state words, CI and review colours, the attention outline).
// Add takes an item (an owned one moves here, its old thread is told), Move hands it to another thread,
// Release leaves it unowned and ends its watches. The list is loaded by ThreadDecisions.
// A row whose item has a Forge node opens its full Forge card (WorkCard.tsx), with Move and Release in the card's
// top bar; a row with none says so and folds out Move and Release in place.

import { createMemo, createSignal, For, onCleanup, onMount, Show, type Component } from 'solid-js'
import {
  ago,
  isDone,
  openWorkCount,
  workGroup,
  workSections,
  workStateWord,
  WORK_SORTS,
  type WorkItem,
  type WorkSort
} from './work-model.js'
import type { ItemsApi } from './work-api.js'
import type { ForgeApi } from './api.js'
import type { ThreadChoice } from './NodeCard.js'
import WorkCard from './WorkCard.js'
import { ATTENTION, STATE_COLORS } from './state-words.js'
import { CI_COLORS, REVIEW_COLORS, REVIEW_GLYPHS } from './style.js'

const SORT_KEY = 'sovereign.work.sort'

function storedSort(): WorkSort {
  try {
    const v = localStorage.getItem(SORT_KEY)
    return WORK_SORTS.some((s) => s.id === v) ? (v as WorkSort) : 'priority'
  } catch {
    return 'priority'
  }
}

const CI_LABEL = { passing: 'CI passing', failing: 'CI failing', pending: 'CI running' } as const
const REVIEW_LABEL = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  review_required: 'Review needed'
} as const

/** The Forge's review states, for the colours and glyphs it draws them in. */
const REVIEW_STATE = {
  approved: 'approved',
  changes_requested: 'changes_requested',
  review_required: 'requested'
} as const

const field =
  'border: 1px solid var(--c-border); background: var(--c-bg); color: var(--c-text); border-radius: 4px; font-size: 12px;'

/** An item's Move and Release: in its row, or in its card's top bar. */
const ItemActions: Component<{
  item: WorkItem
  moveTargets: Array<{ id: string; label: string }>
  busy: boolean
  onMove: (to: string) => void
  onRelease: () => void
}> = (props) => (
  <div class="flex flex-wrap items-center gap-2" data-testid="work-item-actions">
    <select
      aria-label={`Move ${props.item.repo}#${props.item.number} to another thread`}
      disabled={props.busy || props.moveTargets.length === 0}
      value=""
      onChange={(e) => {
        const to = e.currentTarget.value
        e.currentTarget.value = ''
        if (to) props.onMove(to)
      }}
      style={`${field} max-width: 180px; min-height: 28px;`}
    >
      <option value="">Move to thread…</option>
      <For each={props.moveTargets}>{(t) => <option value={t.id}>{t.label || t.id}</option>}</For>
    </select>
    <button
      type="button"
      disabled={props.busy}
      onClick={props.onRelease}
      title="Stop owning this item and end its watches"
      class="min-h-7 cursor-pointer rounded border px-2 text-xs"
      style={{ 'border-color': 'var(--c-border)', background: 'none', color: 'var(--c-text-muted)' }}
    >
      Release
    </button>
  </div>
)

/** What the rows need to open an item's Forge card. Unset: rows only fold out Move and Release. */
export interface WorkCardHost {
  api: ForgeApi
  /** Every thread, for the card's assign picker. */
  threads: () => ThreadChoice[]
  narrow: boolean
  onOpenThread: (id: string) => void
}

const Row: Component<{
  item: WorkItem
  now: number
  moveTargets: Array<{ id: string; label: string }>
  busy: boolean
  /** Kept by the list by task id, so a reload does not close an open row. */
  open: boolean
  onToggle: () => void
  /** Open the item's Forge card; unset: the row folds out Move and Release instead. */
  onOpen?: () => void
  /** Cards are on, so an item with no Forge node says so. */
  cards: boolean
  onMove: (to: string) => void
  onRelease: () => void
}> = (props) => {
  const open = () => props.open
  const i = () => props.item
  const word = () => workStateWord(i())
  const attention = () => workGroup(i()) === 'needs-you'
  const ci = () => {
    const c = i().checks
    return c && c !== 'unknown' ? c : null
  }
  const review = () => {
    const r = i().review
    return r && r !== 'unknown' ? r : null
  }
  const updated = () => ago(i().activityAt, props.now)
  const mine = () => ago(i().ownActivityAt, props.now)
  const pending = () => !isDone(i())
  const opens = () => !!props.onOpen
  return (
    <div
      class="rounded border text-xs"
      style={{
        'border-color': 'var(--c-border)',
        background: 'var(--c-bg-raised, var(--c-bg))',
        color: 'var(--c-text)',
        'box-shadow': `inset 3px 0 0 ${STATE_COLORS[word()]}`,
        outline: attention() ? `2px solid ${ATTENTION.color}` : undefined,
        'outline-offset': '-1px',
        opacity: pending() ? 1 : 0.7
      }}
      data-testid="work-item"
      data-group={workGroup(i())}
      data-task={i().taskId}
    >
      <button
        type="button"
        class="flex w-full cursor-pointer flex-col gap-1 border-none bg-transparent p-2 text-left"
        style={{ color: 'inherit', font: 'inherit' }}
        aria-expanded={!opens() && pending() ? open() : undefined}
        aria-haspopup={opens() ? 'dialog' : undefined}
        title={opens() ? 'Open its Forge card' : undefined}
        disabled={!opens() && !pending()}
        onClick={() => (props.onOpen ? props.onOpen() : props.onToggle())}
        data-testid="work-item-open"
      >
        <span class="flex items-start gap-1.5">
          <Show when={ci()}>
            <span
              class="mt-1 h-2 w-2 shrink-0 rounded-full"
              style={{ background: CI_COLORS[ci()!] ?? undefined }}
              title={CI_LABEL[ci()!]}
            />
          </Show>
          <span class="min-w-0 flex-1">
            <a
              href={i().url}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'var(--c-text-muted)' }}
              onClick={(e) => e.stopPropagation()}
              data-testid="work-item-link"
            >
              {i().repo.split('/').pop()}#{i().number}
            </a>{' '}
            {i().title}
          </span>
          <span class="shrink-0" style={{ color: STATE_COLORS[word()] }} data-testid="work-item-state">
            {word()}
          </span>
        </span>
        <Show when={ci() || review() || i().mergeable === false || (i().comments ?? 0) > 0}>
          <span class="flex flex-wrap items-center gap-x-2 gap-y-0.5" style={{ color: 'var(--c-text-muted)' }}>
            <Show when={ci()}>
              <span data-testid="work-item-ci">{CI_LABEL[ci()!]}</span>
            </Show>
            <Show when={review()}>
              {(r) => (
                <span style={{ color: REVIEW_COLORS[REVIEW_STATE[r()]] }}>
                  {REVIEW_GLYPHS[REVIEW_STATE[r()]]} {REVIEW_LABEL[r()]}
                </span>
              )}
            </Show>
            <Show when={i().mergeable === false}>
              <span style={{ color: ATTENTION.color }}>Conflicts</span>
            </Show>
            <Show when={(i().comments ?? 0) > 0}>
              <span>
                {i().comments} comment{i().comments === 1 ? '' : 's'}
              </span>
            </Show>
          </span>
        </Show>
        <Show when={i().transientState}>
          <span class="italic" data-testid="work-item-status">
            {i().transientState}
          </span>
        </Show>
        <Show when={updated() || mine()}>
          <span style={{ color: 'var(--c-text-muted)' }} data-testid="work-item-times">
            <Show when={updated()}>Updated {updated()}</Show>
            <Show when={updated() && mine()}> · </Show>
            <Show when={mine()}>You {mine()}</Show>
          </span>
        </Show>
        <Show when={props.cards && !opens()}>
          <span style={{ color: 'var(--c-text-muted)' }} data-testid="work-item-no-node">
            Not in the Forge yet
          </span>
        </Show>
      </button>
      <Show when={!opens() && open() && pending()}>
        <div class="px-2 pb-2">
          <ItemActions
            item={i()}
            moveTargets={props.moveTargets}
            busy={props.busy}
            onMove={props.onMove}
            onRelease={props.onRelease}
          />
        </div>
      </Show>
    </div>
  )
}

const WorkView: Component<{
  threadId: string
  items: WorkItem[]
  loading: boolean
  error: string | null
  threads: Array<{ id: string; label: string }>
  api: ItemsApi
  /** Reload the list after a change. */
  reload: () => Promise<void>
  /** A row opens its item's Forge card. */
  card?: WorkCardHost
}> = (props) => {
  const [sort, setSortSignal] = createSignal<WorkSort>(storedSort())
  const setSort = (s: WorkSort) => {
    setSortSignal(s)
    try {
      localStorage.setItem(SORT_KEY, s)
    } catch {
      /* private mode: the choice lasts until reload */
    }
  }
  const [input, setInput] = createSignal('')
  const [failure, setFailure] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [showDone, setShowDone] = createSignal(false)
  const [expanded, setExpanded] = createSignal(new Set<string>())
  const toggle = (taskId: string): void => {
    const next = new Set(expanded())
    if (!next.delete(taskId)) next.add(taskId)
    setExpanded(next)
  }
  const [now, setNow] = createSignal(Date.now())
  onMount(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    onCleanup(() => clearInterval(t))
  })

  const sections = createMemo(() => workSections(props.items, sort()))
  const targets = () => props.threads.filter((t) => t.id !== props.threadId)
  /** The task id of the item whose card is open; the list stays mounted under it, so its sort and scroll are kept. */
  const [opened, setOpened] = createSignal<string | null>(null)
  /** Gone once moved or released: the card closes with it. */
  const openedItem = () => props.items.find((i) => i.taskId === opened() && i.nodeId && i.membrane)
  const move = (item: WorkItem, to: string) => void run(() => props.api.move(props.threadId, item.taskId, to))
  const release = (item: WorkItem) => void run(() => props.api.release(props.threadId, item.taskId))

  async function run(action: () => Promise<void>): Promise<boolean> {
    setBusy(true)
    setFailure('')
    try {
      await action()
      await props.reload()
      return true
    } catch (err) {
      setFailure((err as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function add(e: Event): Promise<void> {
    e.preventDefault()
    const item = input().trim()
    if (!item) return
    if (await run(() => props.api.add(props.threadId, item))) setInput('')
  }

  return (
    <div class="flex min-h-0 flex-1 flex-col" data-testid="work-view">
      <div class="flex items-center justify-between gap-2 px-3 py-2">
        <span class="text-xs" style={{ color: 'var(--c-text-muted)' }} data-testid="work-count">
          {openWorkCount(props.items)} open
        </span>
        <label class="relative flex shrink-0 items-center text-xs" style={{ color: 'var(--c-text-muted)' }}>
          <select
            class="cursor-pointer appearance-none rounded border py-1 pr-5 pl-2 text-xs"
            style={{ background: 'var(--c-bg)', color: 'var(--c-text)', 'border-color': 'var(--c-border)' }}
            aria-label="Sort work"
            data-testid="work-sort"
            value={sort()}
            onChange={(e) => setSort(e.currentTarget.value as WorkSort)}
          >
            <For each={WORK_SORTS}>
              {(s) => (
                <option value={s.id} selected={sort() === s.id}>
                  {s.label}
                </option>
              )}
            </For>
          </select>
          <span class="pointer-events-none absolute right-1.5" aria-hidden="true">
            ▾
          </span>
        </label>
      </div>
      <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 pb-2" data-testid="work-list">
        <Show when={props.error}>
          <div role="alert" class="text-xs" style={{ color: 'var(--c-danger, #f85149)' }}>
            {props.error}
          </div>
        </Show>
        <Show when={props.items.length === 0 && !props.loading}>
          <div class="py-4 text-center text-sm" style={{ color: 'var(--c-text-muted)' }}>
            No pull requests or issues here yet. Add one below.
          </div>
        </Show>
        <For each={sections()}>
          {(section) => {
            const collapsed = () => section.id === 'done' && !showDone()
            return (
              <section class="flex flex-col gap-1.5" data-testid="work-section" data-section={section.id}>
                <Show when={section.label}>
                  <Show
                    when={section.id === 'done'}
                    fallback={
                      <h3 class="m-0 text-xs font-semibold" style={{ color: 'var(--c-text-muted)' }}>
                        {section.label} · {section.items.length}
                      </h3>
                    }
                  >
                    <button
                      type="button"
                      class="m-0 cursor-pointer border-none bg-transparent p-0 text-left text-xs font-semibold"
                      style={{ color: 'var(--c-text-muted)' }}
                      aria-expanded={!collapsed()}
                      onClick={() => setShowDone(!showDone())}
                      data-testid="work-done-toggle"
                    >
                      {collapsed() ? '▸' : '▾'} {section.label} · {section.items.length}
                    </button>
                  </Show>
                </Show>
                <Show when={!collapsed()}>
                  <For each={section.items}>
                    {(item) => (
                      <Row
                        item={item}
                        now={now()}
                        moveTargets={targets()}
                        busy={busy()}
                        open={expanded().has(item.taskId)}
                        onToggle={() => toggle(item.taskId)}
                        onOpen={props.card && item.nodeId && item.membrane ? () => setOpened(item.taskId) : undefined}
                        cards={!!props.card}
                        onMove={(to) => move(item, to)}
                        onRelease={() => release(item)}
                      />
                    )}
                  </For>
                </Show>
              </section>
            )
          }}
        </For>
      </div>
      <form
        onSubmit={(e) => void add(e)}
        class="flex gap-2 border-t px-3 py-2"
        style={{ 'border-color': 'var(--c-border)' }}
      >
        <input
          aria-label="Add a GitHub item"
          placeholder="Link or owner/repo#123"
          value={input()}
          onInput={(e) => setInput(e.currentTarget.value)}
          disabled={busy()}
          class="min-h-8 min-w-0 flex-1 px-2"
          style={field}
        />
        <button
          type="submit"
          disabled={busy() || !input().trim()}
          class="min-h-8 cursor-pointer rounded border px-3 text-sm"
          style={{ 'border-color': 'var(--c-accent)', color: 'var(--c-accent)', background: 'none' }}
        >
          Add
        </button>
      </form>
      <Show when={failure()}>
        <div role="alert" class="px-3 pb-2 text-xs" style={{ color: 'var(--c-danger, #f85149)' }}>
          {failure()}
        </div>
      </Show>
      <Show when={props.card}>
        {(host) => (
          <Show when={openedItem()}>
            {(item) => (
              <WorkCard
                nodeId={item().nodeId!}
                membrane={item().membrane!}
                api={host().api}
                threads={host().threads}
                narrow={host().narrow}
                label={`${item().repo}#${item().number}`}
                actions={
                  <Show when={!isDone(item())}>
                    <ItemActions
                      item={item()}
                      moveTargets={targets()}
                      busy={busy()}
                      onMove={(to) => move(item(), to)}
                      onRelease={() => release(item())}
                    />
                    <Show when={failure()}>
                      <span role="alert" class="text-xs" style={{ color: 'var(--c-danger, #f85149)' }}>
                        {failure()}
                      </span>
                    </Show>
                  </Show>
                }
                onClose={() => setOpened(null)}
                onOpenThread={(id) => {
                  setOpened(null)
                  host().onOpenThread(id)
                }}
              />
            )}
          </Show>
        )}
      </Show>
    </div>
  )
}

export default WorkView
