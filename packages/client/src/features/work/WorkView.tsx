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
import { readAllThreads, type ThreadRow, type WorkItem, type WorkRepo } from './api.js'
import { AddItem } from './AddItem.js'
import type { ListItem } from './work-model.js'
import { CommitDetail } from './CommitDetail.js'
import { GitGraph } from './GitGraph.js'
import { work } from './index.js'
import { setPhoneHeader } from './PhoneHeader.js'
import { PrList } from './PrList.js'
import { WorkHeader } from './WorkHeader.js'
import { workPrefs } from './prefs.js'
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
  moveChoices,
  shortSha,
  stackItems,
  withinHorizon,
  type GraphRow
} from './work-model.js'

type Detail = { kind: 'row'; repo: WorkRepo; row: GraphRow }
type Screen = 'prs' | 'graph' | 'detail' | 'card'

const Empty: Component<{ text: string }> = (props) => (
  <p class="p-4 text-xs text-[var(--c-text-muted)]" data-testid="work-empty">
    {props.text}
  </p>
)

export const WorkView: Component = () => {
  const desktop = createDesktopLayout()
  /** The task id of the item whose Forge card is open */
  const [selected, setSelected] = createSignal<string | null>(null)
  const [detail, setDetail] = createSignal<Detail | null>(null)
  const [screen, setScreen] = createSignal<Screen>('prs')
  const prefs = workPrefs
  /** The stack whose list is open (an item key); null = the main list */
  const [stackKey, setStackKey] = createSignal<string | null>(null)
  const [now, setNow] = createSignal(Date.now())
  const tick = setInterval(() => setNow(Date.now()), 60_000)
  onCleanup(() => clearInterval(tick))
  createEffect(() => {
    if (work.data()) setNow(Date.now())
  })

  createEffect(() => {
    const id = threadKey()
    if (!id) return
    setSelected(null)
    setStackKey(null)
    setDetail(null)
    setScreen('prs')
    onCleanup(work.open(id, activeWorkspace()?.orgId ?? null))
  })

  const repos = () => work.data()?.repos ?? []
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
  const scopeOf = (repo: WorkRepo) => scopePrs().filter((p) => repo.prs.includes(p))
  createEffect(() => {
    work.setScope(Object.fromEntries(repos().map((r) => [r.repo, graphBranches(scopeOf(r))])))
  })
  onCleanup(() => work.setScope(null))
  /** The selected item as the latest read has it; gone once it left the thread */
  const picked = createMemo(() => pickedItem(repos(), selected()))
  // An item that left the thread is forgotten: it does not reopen when it comes back (keptPick)
  createEffect(() => {
    const id = selected()
    if (keptPick(repos(), id, !!work.data()) !== id) setSelected(null)
  })
  /** The phone's screen: the card's screen falls back to the list once its item has gone */
  const shown = () => (screen() === 'card' && !picked() ? 'prs' : screen())
  const openStackItem = (item: ListItem) => setStackKey(item.key)
  const closeStack = () => setStackKey(null)
  const select = (_repo: WorkRepo, pr: WorkItem) => {
    setSelected(desktop() && selected() === pr.taskId ? null : pr.taskId)
    setScreen('card')
  }
  // An added item opens its card: its group may be folded (Parked holds an item quiet for a week), so the list alone
  // would not show it.
  const added = async (taskId: string) => {
    await work.reload()
    setSelected(taskId)
    setScreen('card')
  }
  const closeCard = () => {
    setSelected(null)
    setScreen('prs')
  }
  const openRow = (repo: WorkRepo, row: GraphRow) => {
    setDetail({ kind: 'row', repo, row })
    setScreen('detail')
  }
  const openThread = (id: string) => {
    if (id === threadKey()) return
    setActiveView('workspace')
    switchThread(id)
  }
  // Move offers every open thread of every workspace, not only the active one's (the store's). Read again on a thread
  // switch and when the store's list changes (a thread made, renamed or archived), not on each activity bump. Until a
  // read answers the store's threads stand in; a failed read keeps the last list.
  const [everyThread, setEveryThread] = createSignal<{
    threads: ThreadRow[]
    membranes: Array<{ id: string; name: string }>
  } | null>(null)
  const storeShape = createMemo(() =>
    storeThreads()
      .map((t) => `${t.id}\u0000${t.label}\u0000${t.archived ? 1 : 0}`)
      .join('\u0001')
  )
  createEffect(() => {
    threadKey()
    storeShape()
    let live = true
    onCleanup(() => (live = false))
    readAllThreads().then(
      (all) => live && setEveryThread(all),
      () => {}
    )
  })
  const threadChoices = createMemo(() => {
    const all = everyThread()
    const threads: ThreadRow[] = all?.threads.length ? all.threads : storeThreads()
    const own = threads.find((t) => t.id === threadKey())?.membraneId
    return moveChoices(threads, all?.membranes ?? [], own)
  })
  const selectedId = () => detail()?.row.id ?? null

  const graphs = (
    <div class="min-h-0 flex-1 overflow-auto" data-testid="work-graphs">
      <For
        each={repos().filter((r) => r.checkout && (work.data()?.graphs[r.repo] || work.data()?.graphErrors[r.repo]))}
      >
        {(repo) => {
          const rows = createMemo(() => graphRows({ ...repo, prs: scopeOf(repo) }, work.data()?.graphs[repo.repo]))
          const lanes = createMemo(() => graphLanes(rows()))
          return (
            <section>
              <Show when={desktop()}>
                <h3 class="px-3 py-1.5 text-[10px] font-semibold tracking-wider text-[var(--c-text-muted)] uppercase">
                  {repo.repo}
                </h3>
              </Show>
              <Show when={work.data()?.graphErrors[repo.repo]}>
                {(message) => (
                  <p class="px-3 py-1 text-[11px] text-[var(--c-danger,#f85149)]" data-testid="work-graph-error">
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
              <Show when={work.data()?.graphs[repo.repo]?.truncated}>
                <p class="px-3 py-2 text-[11px] text-[var(--c-text-muted)]">Older commits are not shown.</p>
              </Show>
            </section>
          )
        }}
      </For>
      <Show
        when={!Object.keys(work.data()?.graphs ?? {}).length && !Object.keys(work.data()?.graphErrors ?? {}).length}
      >
        <Empty text={work.graphsLoading() ? 'Loading the graph…' : 'No branches to draw.'} />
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
      <AddItem threadId={threadKey()} onAdded={(id) => void added(id)} />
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
              onChanged={() => void work.reload()}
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
    if (desktop() || !work.data()) return setPhoneHeader(null)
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
              data-testid="work-open-graph"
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
            onChanged={() => void work.reload()}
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
    <Show when={work.error()}>
      <p class="px-3 py-1 text-[11px] text-[var(--c-danger,#f85149)]">{work.error()}</p>
    </Show>
  )

  return (
    <div class="relative flex h-full min-h-0 min-w-0 flex-col bg-[var(--c-bg)]" data-testid="work-view">
      <Show when={desktop()}>
        <WorkHeader />
      </Show>
      {status}
      <Show when={!work.data() && !work.error()}>
        <Empty text="Loading…" />
      </Show>
      <Show when={work.data()}>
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
