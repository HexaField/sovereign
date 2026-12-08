import type { Component } from 'solid-js'
import { Show, createSignal, createMemo, createEffect, on } from 'solid-js'
import type { ScmStore } from '../../../scm/store.js'
import type { ScmChange, ScmCheckout, ScmScope } from '../../../scm/types.js'
import { splitUncommitted } from '../../../scm/model.js'
import { useHeld } from '../../../scm/use-scm.js'
import { fetchBranches, fetchCommits, postGit, type CommitInfo, type GitAction } from '../git-panel-load.js'
import { FileRow, FileSection } from './FileSection.js'
import { BranchPicker } from './BranchPicker.js'
import { CommitBox } from './CommitBox.js'
import { SyncBar } from './SyncBar.js'
import { CommitLog } from './CommitLog.js'
import { InlineDiff } from './InlineDiff.js'
import { GONE_MESSAGE } from './GitOverview.js'

/** What the detail can do to a checkout: only an org project's main checkout reaches the old action routes. */
export interface GitTarget {
  orgId: string
  projectId: string
}

/**
 * One checkout: branch, commit box, pull/push, the uncommitted changes in sections, the commit log and an inline
 * diff. Changes and the open diff come from the `scm` store (held, so a push re-reads them); actions go to the old
 * routes and then refresh the scope. A worktree has no project, so its detail is read-only.
 */
export const GitDetail: Component<{
  store: ScmStore
  scope: ScmScope
  checkout: ScmCheckout
  target: GitTarget | null
}> = (props) => {
  const id = () => props.checkout.id
  const changes = useHeld(props.store, () => (props.checkout.missing ? null : props.store.changes(id(), 'uncommitted')))
  const sections = createMemo(() => splitUncommitted(changes()?.()?.changes ?? []))
  const [openPath, setOpenPath] = createSignal<string | null>(null)
  const diff = useHeld(props.store, () => {
    const p = openPath()
    return p ? props.store.fileDiff(id(), 'uncommitted', p) : null
  })

  const [actionError, setActionError] = createSignal<string | null>(null)
  const [pushing, setPushing] = createSignal(false)
  const [pulling, setPulling] = createSignal(false)
  const [checkingOut, setCheckingOut] = createSignal(false)
  const [commits, setCommits] = createSignal<CommitInfo[]>([])
  const [collapsed, setCollapsed] = createSignal<Record<string, boolean>>({ commits: true })
  const toggle = (key: string) => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))
  const isCollapsed = (key: string) => !!collapsed()[key]

  const loadCommits = async () => {
    const t = props.target
    setCommits(t ? await fetchCommits(t.orgId, t.projectId).catch(() => []) : [])
  }
  // The log follows HEAD: a commit, pull or checkout here or elsewhere moves it, and the scope's push re-reads it
  createEffect(
    on(
      () => [props.target?.projectId, props.checkout.head] as const,
      () => void loadCommits()
    )
  )

  /** Run an old-route action, then re-read the scope (status, held changes, the open diff). */
  const act = async (action: GitAction, body: Record<string, unknown> = {}): Promise<boolean> => {
    const t = props.target
    if (!t) return false
    setActionError(null)
    try {
      await postGit(action, t.orgId, t.projectId, body)
      return true
    } catch (e: unknown) {
      setActionError((e as Error).message)
      return false
    } finally {
      await props.store.refresh(props.scope)
    }
  }
  const stage = (paths: string[]) => paths.length > 0 && void act('stage', { paths })
  const unstage = (paths: string[]) => paths.length > 0 && void act('unstage', { paths })
  const paths = (files: ScmChange[]) => files.map((f) => f.path)

  const withFlag = async (set: (v: boolean) => void, fn: () => Promise<boolean>) => {
    set(true)
    try {
      return await fn()
    } finally {
      set(false)
    }
  }
  const pull = () => withFlag(setPulling, () => act('pull'))
  // A push leaves HEAD where it was but moves the remote refs the log shows
  const push = () =>
    withFlag(setPushing, async () => {
      const ok = await act('push')
      if (ok) void loadCommits()
      return ok
    })
  const sync = async () => {
    if (await pull()) await push()
  }
  const checkoutBranch = (branch: string, create?: boolean) =>
    void withFlag(setCheckingOut, () => act('checkout', { branch, create }))

  const toggleDiff = (path: string) => setOpenPath(openPath() === path ? null : path)
  const row = (f: ScmChange, opts: { stage?: boolean; unstage?: boolean; badge?: boolean; muted?: boolean }) => (
    <FileRow
      change={f}
      badge={opts.badge}
      textClass={
        opts.muted
          ? 'text-[var(--c-text-muted)]'
          : f.status === 'conflicted'
            ? 'text-[var(--c-error,#ef4444)]'
            : 'text-[var(--c-text)]'
      }
      active={openPath() === f.path}
      onStage={opts.stage && props.target ? () => stage([f.path]) : undefined}
      onUnstage={opts.unstage && props.target ? () => unstage([f.path]) : undefined}
      onOpen={() => toggleDiff(f.path)}
    />
  )
  const writable = () => !!props.target
  const clean = () => {
    const s = sections()
    return s.conflicted.length + s.staged.length + s.unstaged.length + s.untracked.length === 0
  }

  return (
    <Show
      when={!props.checkout.missing}
      fallback={<p class="p-2 text-xs text-[var(--c-text-muted)]">{GONE_MESSAGE}</p>}
    >
      <BranchPicker
        branch={props.checkout.branch}
        busy={checkingOut()}
        loadBranches={props.target ? () => fetchBranches(props.target!.orgId, props.target!.projectId) : undefined}
        onCheckout={props.target ? checkoutBranch : undefined}
      />
      <Show
        when={writable()}
        fallback={
          <p class="px-1 text-[10px] text-[var(--c-text-muted)]">
            Worktree: read-only here (no project to act through)
          </p>
        }
      >
        <CommitBox stagedCount={sections().staged.length} onCommit={(message) => act('commit', { message })} />
        <SyncBar
          ahead={props.checkout.ahead}
          behind={props.checkout.behind}
          pushing={pushing()}
          pulling={pulling()}
          onPull={() => void pull()}
          onPush={() => void push()}
          onSync={() => void sync()}
        />
      </Show>
      <Show when={actionError()}>
        <div class="rounded bg-[rgba(239,68,68,0.1)] px-2 py-1 text-xs text-[var(--c-error,#ef4444)]">
          {actionError()}
        </div>
      </Show>

      <Show
        when={changes()?.()}
        fallback={
          <p class="p-2 text-xs text-[var(--c-text-muted)]">
            {changes()?.error() ? 'Could not load git status' : 'Loading…'}
          </p>
        }
      >
        {/* Staging a conflicted file marks it resolved */}
        <FileSection
          label="Merge Conflicts"
          files={sections().conflicted}
          collapsed={isCollapsed('conflicted')}
          onToggle={() => toggle('conflicted')}
          colorClass="text-[var(--c-error,#ef4444)]"
          row={(f) => row(f, { stage: true })}
        />
        <FileSection
          label="Staged Changes"
          files={sections().staged}
          collapsed={isCollapsed('staged')}
          onToggle={() => toggle('staged')}
          colorClass="text-[var(--c-success,#22c55e)]"
          actionLabel={writable() ? 'Unstage All' : undefined}
          onAction={() => unstage(paths(sections().staged))}
          row={(f) => row(f, { unstage: true })}
        />
        <FileSection
          label="Changes"
          files={sections().unstaged}
          collapsed={isCollapsed('changes')}
          onToggle={() => toggle('changes')}
          colorClass="text-[var(--c-warning,#f59e0b)]"
          actionLabel={writable() ? 'Stage All' : undefined}
          onAction={() => stage([...paths(sections().unstaged), ...paths(sections().untracked)])}
          row={(f) => row(f, { stage: true })}
        />
        <FileSection
          label="Untracked"
          files={sections().untracked}
          collapsed={isCollapsed('untracked')}
          onToggle={() => toggle('untracked')}
          colorClass="text-[var(--c-text-muted)]"
          actionLabel={writable() ? 'Stage All' : undefined}
          onAction={() => stage(paths(sections().untracked))}
          row={(f) => row(f, { stage: true, badge: false, muted: true })}
        />
        <Show when={clean()}>
          <p class="px-1 py-2 text-xs text-[var(--c-text-muted)]">✓ Working tree clean</p>
        </Show>
      </Show>

      <Show when={writable()}>
        <CommitLog commits={commits()} collapsed={isCollapsed('commits')} onToggle={() => toggle('commits')} />
      </Show>

      <Show when={openPath() && diff()}>
        <InlineDiff path={openPath()!} diff={diff()!} onClose={() => setOpenPath(null)} />
      </Show>
    </Show>
  )
}
