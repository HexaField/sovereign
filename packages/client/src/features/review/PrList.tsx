// The thread's PRs, by repo. A row is one PR: number and title, state, CI, its branch, where its worktree is, what is
// uncommitted there and how far the branch is from its base. A click chooses the PR (its lane lights up in the
// graph); Review opens the Forge review of it.

import { For, Show, type Component } from 'solid-js'
import type { ReviewPr, ReviewRepo } from './api.js'
import { aheadBehind, CI_COLOR, CI_LABEL, shortPath, STATE_COLOR } from './review-model.js'

export const PrList: Component<{
  repos: ReviewRepo[]
  chosen: Set<string>
  onChoose: (pr: ReviewPr) => void
  onReview: (repo: ReviewRepo, pr: ReviewPr) => void
}> = (props) => (
  <div class="text-xs" data-testid="review-prs">
    <For each={props.repos}>
      {(repo) => (
        <section class="mb-2">
          <h3
            class="sticky top-0 truncate px-3 py-1.5 text-[10px] font-semibold tracking-wider uppercase"
            style={{ color: 'var(--c-text-muted)', background: 'var(--c-bg)' }}
          >
            {repo.repo}
          </h3>
          <Show when={!repo.checkout}>
            <p class="px-3 pb-1" style={{ color: 'var(--c-text-muted)' }}>
              No checkout of this repo here.
            </p>
          </Show>
          <For each={repo.prs}>
            {(pr) => (
              <div
                class="flex flex-col gap-0.5 border-l-2 px-3 py-1.5"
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
                <div class="flex min-w-0 flex-wrap items-center gap-x-2" style={{ color: 'var(--c-text-muted)' }}>
                  <code class="truncate" title={pr.head ?? undefined}>
                    {pr.head ?? 'branch unknown'}
                  </code>
                  <Show when={aheadBehind(pr.branch)}>
                    <span title="Ahead of and behind the base">{aheadBehind(pr.branch)}</span>
                  </Show>
                </div>
                <div class="flex min-w-0 items-center gap-2" style={{ color: 'var(--c-text-muted)' }}>
                  <span class="min-w-0 flex-1 truncate" title={pr.worktree?.path} data-worktree>
                    {pr.worktree ? shortPath(pr.worktree.path) : 'No worktree'}
                  </span>
                  <Show when={pr.worktree && pr.worktree.uncommitted > 0}>
                    <span style={{ color: 'var(--c-warning, #d29922)' }} title="Files with uncommitted changes">
                      {pr.worktree!.uncommitted} uncommitted
                    </span>
                  </Show>
                  <button
                    type="button"
                    class="shrink-0 cursor-pointer rounded border px-2 py-0.5 text-[11px] hover:opacity-80"
                    style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)', background: 'var(--c-bg)' }}
                    onClick={() => props.onReview(repo, pr)}
                  >
                    Review
                  </button>
                </div>
              </div>
            )}
          </For>
        </section>
      )}
    </For>
  </div>
)
