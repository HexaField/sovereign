// The IDE's Review view: the thread's PRs on the left, the commit graph of their branches in the middle, and under it
// what a chosen commit or worktree changed, or the Forge review of a PR. On a phone the three are screens:
// PRs → graph → detail. The PR list is a few live pieces of work (a time horizon, groups by next action, stacks as
// one row) and the graph draws only what the list or the selection names: a PR, a stack, or the PRs the list shows.

import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Component } from 'solid-js'
import { createDesktopLayout } from '../../lib/media-query.js'
import { scm } from '../scm/index.js'
import { threadKey } from '../threads/store.js'
import { activeWorkspace } from '../workspace/store.js'
import type { ReviewPr, ReviewRepo } from './api.js'
import type { ListItem } from './review-model.js'
import { CommitDetail } from './CommitDetail.js'
import { GitGraph } from './GitGraph.js'
import { review } from './index.js'
import { setPhoneHeader, setPrTab } from './PhoneHeader.js'
import { PrList } from './PrList.js'
import { ReviewHeader } from './ReviewHeader.js'
import { PrReview } from './PrReview.js'
import { reviewPrefs } from './prefs.js'
import {
  graphBranches,
  graphLanes,
  graphRows,
  groupItems,
  isStack,
  listedPrs,
  listItems,
  shortSha,
  stackItems,
  withinHorizon,
  type GraphRow
} from './review-model.js'

type Detail = { kind: 'row'; repo: ReviewRepo; row: GraphRow } | { kind: 'pr'; pr: ReviewPr }
type Screen = 'prs' | 'graph' | 'detail'

const Empty: Component<{ text: string }> = (props) => (
  <p class="p-4 text-xs text-[var(--c-text-muted)]" data-testid="review-empty">
    {props.text}
  </p>
)

export const ReviewView: Component = () => {
  const desktop = createDesktopLayout()
  const [chosen, setChosen] = createSignal<Set<string>>(new Set())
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
    setChosen(new Set<string>())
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
  const groups = createMemo(() => groupItems(openStack() ? stackItems(openStack()!, now()) : horizon().shown))
  const listed = createMemo(() => listedPrs(groups(), prefs.parkedOpen()))
  /** The PRs the graph draws: the chosen ones, else the open stack, else what the list shows */
  const scopePrs = createMemo(() => {
    const pick = listed().filter((p) => chosen().has(p.taskId))
    return pick.length ? pick : (openStack()?.prs ?? listed())
  })
  const scopeOf = (repo: ReviewRepo) => scopePrs().filter((p) => repo.prs.includes(p))
  createEffect(() => {
    review.setScope(Object.fromEntries(repos().map((r) => [r.repo, graphBranches(scopeOf(r))])))
  })
  onCleanup(() => review.setScope(null))
  const openStackItem = (item: ListItem) => {
    setChosen(new Set<string>())
    setStackKey(item.key)
  }
  const closeStack = () => {
    setChosen(new Set<string>())
    setStackKey(null)
  }
  const choose = (pr: ReviewPr) => {
    const next = new Set(chosen())
    if (!next.delete(pr.taskId)) next.add(pr.taskId)
    setChosen(next)
    setScreen('graph')
  }
  const openReview = (_repo: ReviewRepo, pr: ReviewPr) => {
    setPrTab('review')
    setDetail({ kind: 'pr', pr })
    setScreen('detail')
  }
  const openRow = (repo: ReviewRepo, row: GraphRow) => {
    setDetail({ kind: 'row', repo, row })
    setScreen('detail')
  }
  const selectedId = () => {
    const d = detail()
    return d?.kind === 'row' ? d.row.id : null
  }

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
    <div class="min-h-0 flex-1 overflow-auto">
      <PrList
        groups={groups()}
        withRepo={repos().length > 1}
        chosen={chosen()}
        horizon={prefs.horizon()}
        onHorizon={prefs.setHorizon}
        hidden={horizon().hidden}
        parkedOpen={prefs.parkedOpen()}
        onParkedOpen={prefs.setParkedOpen}
        onChoose={choose}
        onReview={openReview}
        onOpenStack={openStackItem}
        stack={
          openStack() ? { title: openStack()!.prs[0].title, onBack: closeStack, backInHeader: !desktop() } : undefined
        }
      />
    </div>
  )

  // The phone's header row (PhoneHeader): the screen's title, a Back below the PR list, the tabs on the PR screen
  createEffect(() => {
    if (desktop() || !repos().length) return setPhoneHeader(null)
    const d = detail()
    const s = screen()
    if (s === 'prs') {
      const stack = openStack()
      return setPhoneHeader(
        stack
          ? { title: stack.prs[0].title, onBack: closeStack, horizon: true }
          : { title: 'Pull requests', horizon: true }
      )
    }
    if (s === 'graph') {
      const names = repos().map((r) => r.repo)
      return setPhoneHeader({ title: names.join(', '), onBack: () => setScreen('prs') })
    }
    const onBack = () => setScreen('graph')
    if (d?.kind === 'pr') return setPhoneHeader({ title: `#${d.pr.number} ${d.pr.title}`, onBack, tabs: true })
    const title =
      d?.kind === 'row'
        ? d.row.kind === 'commit'
          ? d.row.commit.subject
          : `Uncommitted changes (${d.row.worktree.uncommitted})`
        : ''
    setPhoneHeader({ title, onBack, viewMode: true })
  })
  onCleanup(() => setPhoneHeader(null))

  const detailPane = () => {
    const d = detail()
    if (!d) return <Empty text="Pick a commit or a PR." />
    if (d.kind === 'pr') return <PrReview pr={d.pr} narrow={!desktop()} />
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
      <Show when={review.data() && !repos().length}>
        <Empty text="This thread has no PRs yet." />
      </Show>
      <Show when={repos().length}>
        <Show
          when={desktop()}
          fallback={
            <div class="flex min-h-0 flex-1 flex-col">
              <Show when={screen() === 'prs'}>{list}</Show>
              <Show when={screen() === 'graph'}>{graphs}</Show>
              <Show when={screen() === 'detail'}>{detailPane()}</Show>
            </div>
          }
        >
          <div class="flex min-h-0 flex-1">
            <div class="flex w-[300px] shrink-0 flex-col border-r border-[var(--c-border)]">{list}</div>
            <div class="flex min-w-0 flex-1 flex-col">
              <div class="flex min-h-0 flex-col" style={{ flex: detail() ? '1 1 40%' : '1 1 100%' }}>
                {graphs}
              </div>
              <Show when={detail()}>
                <div class="min-h-0 flex-[1_1_60%] border-t border-[var(--c-border)]">{detailPane()}</div>
              </Show>
            </div>
          </div>
        </Show>
      </Show>
    </div>
  )
}
