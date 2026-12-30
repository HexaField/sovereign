// The IDE's Work view: the thread's PRs and issues on the left (PrList), with Add under them; on the right the commit
// graph of the listed PRs' branches, and under it what a chosen commit or worktree changed. A selected item opens its
// full Forge card (WorkCard) in the right pane instead, with Move and Release in its header; its close goes back to
// the graph. On a phone each is a screen: the list (its Graph button opens the graph), the card, the graph, a commit.
// The graph draws the open stack, else what the list shows.

import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Component } from 'solid-js'
import { createDesktopLayout } from '../../lib/media-query.js'
import WorkCard, { ItemActions } from '../forge/WorkCard.js'
import { setActiveView } from '../nav/store.js'
import { scm } from '../scm/index.js'
import { switchThread, threadKey, threads as storeThreads } from '../threads/store.js'
import { activeWorkspace } from '../workspace/store.js'
import type { ReviewPr, ReviewRepo } from './api.js'
import { AddItem } from './AddItem.js'
import type { ListItem } from './review-model.js'
import { CommitDetail } from './CommitDetail.js'
import { GitGraph } from './GitGraph.js'
import { review } from './index.js'
import { setPhoneHeader } from './PhoneHeader.js'
import { PrList } from './PrList.js'
import { ReviewHeader } from './ReviewHeader.js'
import { reviewPrefs } from './prefs.js'
import {
  graphBranches,
  graphLanes,
  graphRows,
  groupItems,
  isStack,
  keptPick,
  pickedItem,
  listedPrs,
  listItems,
  shortSha,
  stackItems,
  withinHorizon,
  type GraphRow
} from './review-model.js'

type Detail = { kind: 'row'; repo: ReviewRepo; row: GraphRow }
type Screen = 'prs' | 'graph' | 'detail' | 'card'

const Empty: Component<{ text: string }> = (props) => (
  <p class="p-4 text-xs text-[var(--c-text-muted)]" data-testid="review-empty">
    {props.text}
  </p>
)

export const ReviewView: Component = () => {
  const desktop = createDesktopLayout()
  /** The task id of the item whose Forge card is open */
  const [selected, setSelected] = createSignal<string | null>(null)
  const [detail, setDetail] = createSignal<Detail | null>(null)
  const [screen, setScreen] = createSignal<Screen>('prs')
  const prefs = reviewPrefs
  /** The stack whose list is open (an item key); null = the main list */
  const [stackKey, setStackKey] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())
  const tick = setInterval(() => setNow(Date.now()), 60_000)
  onCleanup(() => clearInterval(tick))
  createEffect(() => {
    if (review.data()) setNow(Date.now())
  })

  createEffect(() => {
    const id = threadKey()
    if (!id) return
    setSelected(null)
    setStackKey(null)
    setDetail(null)
    setScreen('prs')
    onCleanup(review.open(id, activeWorkspace()?.orgId ?? null))
  })

  const repos = () => review.data()?.repos ?? []
  const items = createMemo(() => listItems(repos(), now()))
  const horizon = createMemo(() => withinHorizon(items(), prefs.horizon(), now()))
  const openStack = createMemo(() => {
    const key = stackKey()
    return key ? items().find((i) => i.key === key && isStack(i)) : undefined
  })
  const groups = createMemo(() =>
    openStack() ? groupItems(stackItems(openStack()!, now())) : groupItems(horizon().shown, prefs.sort(), now())
  )
  const listed = createMemo(() => listedPrs(groups(), prefs.groupOpen))
  /** The PRs the graph draws: the open stack, else what the list shows */
  const scopePrs = createMemo(() => openStack()?.prs ?? listed())
  const scopeOf = (repo: ReviewRepo) => scopePrs().filter((p) => repo.prs.includes(p))
  createEffect(() => {
    review.setScope(Object.fromEntries(repos().map((r) => [r.repo, graphBranches(scopeOf(r))])))
  })
  onCleanup(() => review.setScope(null))
  /** The selected item as the latest read has it; gone once it left the thread */
  const picked = createMemo(() => pickedItem(repos(), selected()))
  // An item that left the thread is forgotten: it does not reopen when it comes back (keptPick)
  createEffect(() => {
    const id = selected()
    if (keptPick(repos(), id, !!review.data()) !== id) setSelected(null)
  })
  /** The phone's screen: the card's screen falls back to the list once its item has gone */
  const shown = () => (screen() === 'card' && !picked() ? 'prs' : screen())
  const openStackItem = (item: ListItem) => setStackKey(item.key)
  const closeStack = () => setStackKey(null)
  const select = (_repo: ReviewRepo, pr: ReviewPr) => {
    setSelected(desktop() && selected() === pr.taskId ? null : pr.taskId)
    setScreen('card')
  }
  const closeCard = () => {
    setSelected(null)
    setScreen('prs')
  }
  const openRow = (repo: ReviewRepo, row: GraphRow) => {
    setDetail({ kind: 'row', repo, row })
    setScreen('detail')
  }
  const openThread = (id: string) => {
    if (id === threadKey()) return
    setActiveView('workspace')
    switchThread(id)
  }
  const threadChoices = () => storeThreads()
  const selectedId = () => detail()?.row.id ?? null

  const graphs = (
    <div class="min-h-0 flex-1 overflow-auto" data-testid="review-graphs">
      <For
        each={repos().filter(
          (r) => r.checkout && (review.data()?.graphs[r.repo] || review.data()?.graphErrors[r.repo])
        )}
      >
        {(repo) => {
          const rows = createMemo(() => graphRows({ ...repo, prs: scopeOf(repo) }, review.data()?.graphs[repo.repo]))
          const lanes = createMemo(() => graphLanes(rows()))
          return (
            <section>
              <Show when={desktop()}>
                <h3 class="px-3 py-1.5 text-[10px] font-semibold tracking-wider text-[var(--c-text-muted)] uppercase">
                  {repo.repo}
                </h3>
              </Show>
              <Show when={review.data()?.graphErrors[repo.repo]}>
                {(message) => (
                  <p class="px-3 py-1 text-[11px] text-[var(--c-danger,#f85149)]" data-testid="review-graph-error">
                    Could not read the graph of {repo.repo}: {message()}
                  </p>
                )}
              </Show>
              <GitGraph
                rows={rows()}
                lanes={lanes()}
                worktrees={repo.worktrees}
                highlight={null}
                selected={selectedId()}
                roomy={!desktop()}
                onSelect={(id) => {
                  const row = rows().find((r) => r.id === id)
                  if (row) openRow(repo, row)
                }}
              />
              <Show when={review.data()?.graphs[repo.repo]?.truncated}>
                <p class="px-3 py-2 text-[11px] text-[var(--c-text-muted)]">Older commits are not shown.</p>
              </Show>
            </section>
          )
        }}
      </For>
      <Show
        when={!Object.keys(review.data()?.graphs ?? {}).length && !Object.keys(review.data()?.graphErrors ?? {}).length}
      >
        <Empty text={review.graphsLoading() ? 'Loading the graph…' : 'No branches to draw.'} />
      </Show>
    </div>
  )

  const list = (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="min-h-0 flex-1 overflow-auto">
        <Show when={repos().length} fallback={<Empty text="This thread owns no PRs or issues yet. Add one below." />}>
          <PrList
            groups={groups()}
            withRepo={repos().length > 1}
            selected={picked()?.pr.taskId ?? null}
            now={now()}
            horizon={prefs.horizon()}
            onHorizon={prefs.setHorizon}
            hidden={horizon().hidden}
            groupOpen={prefs.groupOpen}
            onGroupOpen={prefs.setGroupOpen}
            onSelect={select}
            onOpenStack={openStackItem}
            stack={
              openStack()
                ? { title: openStack()!.prs[0].title, onBack: closeStack, backInHeader: !desktop() }
                : undefined
            }
          />
        </Show>
      </div>
      <AddItem threadId={threadKey()} onAdded={() => void review.reload()} />
    </div>
  )

  const card = () => (
    <Show when={picked()?.pr.taskId} keyed>
      {(taskId) => (
        <Show when={picked()?.pr.taskId === taskId ? picked() : null}>
          {(p) => (
            <WorkCard
              threadId={threadKey()}
              repo={p().repo.repo}
              item={p().pr}
              threads={threadChoices}
              narrow={!desktop()}
              onClose={closeCard}
              onChanged={() => void review.reload()}
              onOpenThread={openThread}
            />
          )}
        </Show>
      )}
    </Show>
  )
  const hasGraph = () => repos().some((r) => r.checkout && r.prs.some((p) => p.kind === 'pr'))

  // The phone's header row (PhoneHeader): the screen's title, a Back below the list, the list's sort, horizon and
  // Graph button, the card's Move and Release
  createEffect(() => {
    if (desktop() || !review.data()) return setPhoneHeader(null)
    const d = detail()
    const s = shown()
    if (s === 'prs') {
      const stack = openStack()
      const graph = hasGraph()
        ? () => (
            <button
              type="button"
              class="shrink-0 cursor-pointer rounded border border-[var(--c-border)] bg-transparent px-2 py-1 text-xs text-[var(--c-text)]"
              onClick={() => setScreen('graph')}
              data-testid="review-open-graph"
            >
              Graph
            </button>
          )
        : undefined
      return setPhoneHeader(
        stack
          ? { title: stack.prs[0].title, onBack: closeStack, list: true, stack: true, end: graph }
          : { title: '', list: true, end: graph }
      )
    }
    if (s === 'card') {
      const p = picked()!
      return setPhoneHeader({
        title: `#${p.pr.number} ${p.pr.title}`,
        onBack: () => setScreen('prs'),
        end: () => (
          <ItemActions
            threadId={threadKey()}
            repo={p.repo.repo}
            item={p.pr}
            threads={threadChoices}
            compact
            onChanged={() => void review.reload()}
          />
        )
      })
    }
    if (s === 'graph') {
      const names = repos().map((r) => r.repo)
      return setPhoneHeader({ title: names.join(', '), onBack: () => setScreen('prs') })
    }
    const title = d
      ? d.row.kind === 'commit'
        ? d.row.commit.subject
        : `Uncommitted changes (${d.row.worktree.uncommitted})`
      : ''
    setPhoneHeader({ title, onBack: () => setScreen('graph'), viewMode: true })
  })
  onCleanup(() => setPhoneHeader(null))

  const detailPane = () => {
    const d = detail()
    if (!d) return <Empty text="Pick a commit." />
    const { repo, row } = d
    if (row.kind === 'commit') {
      return (
        <CommitDetail
          store={scm}
          checkout={repo.checkout!.id}
          against={`commit:${row.commit.sha}`}
          title={row.commit.subject}
          subtitle={`${shortSha(row.commit.sha)} · ${row.commit.author}`}
          bare={!desktop()}
        />
      )
    }
    return (
      <CommitDetail
        store={scm}
        checkout={row.worktree.id}
        against="uncommitted"
        title={`Uncommitted changes (${row.worktree.uncommitted})`}
        subtitle={row.worktree.path}
        bare={!desktop()}
      />
    )
  }

  const status = (
    <Show when={review.error()}>
      <p class="px-3 py-1 text-[11px] text-[var(--c-danger,#f85149)]">{review.error()}</p>
    </Show>
  )

  return (
    <div class="relative flex h-full min-h-0 min-w-0 flex-col bg-[var(--c-bg)]" data-testid="review-view">
      <Show when={desktop()}>
        <ReviewHeader />
      </Show>
      {status}
      <Show when={!review.data() && !review.error()}>
        <Empty text="Loading…" />
      </Show>
      <Show when={review.data()}>
        <Show
          when={desktop()}
          fallback={
            <div class="flex min-h-0 flex-1 flex-col">
              <Show when={shown() === 'prs'}>{list}</Show>
              <Show when={shown() === 'card'}>{card()}</Show>
              <Show when={shown() === 'graph'}>{graphs}</Show>
              <Show when={shown() === 'detail'}>{detailPane()}</Show>
            </div>
          }
        >
          <div class="flex min-h-0 flex-1">
            <div class="flex w-[300px] shrink-0 flex-col border-r border-[var(--c-border)]">{list}</div>
            <Show
              when={picked()}
              fallback={
                <div class="flex min-w-0 flex-1 flex-col">
                  <div class="flex min-h-0 flex-col" style={{ flex: detail() ? '1 1 40%' : '1 1 100%' }}>
                    {graphs}
                  </div>
                  <Show when={detail()}>
                    <div class="min-h-0 flex-[1_1_60%] border-t border-[var(--c-border)]">{detailPane()}</div>
                  </Show>
                </div>
              }
            >
              <div class="flex min-w-0 flex-1 flex-col">{card()}</div>
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  )
}
