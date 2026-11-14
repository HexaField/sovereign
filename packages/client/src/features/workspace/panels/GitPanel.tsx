import type { Component } from 'solid-js'
import { Show, createSignal, createMemo, createEffect, on } from 'solid-js'
import { activeWorkspace } from '../store.js'
import { scm } from '../../scm/index.js'
import type { ScmStore } from '../../scm/store.js'
import type { ScmCheckout } from '../../scm/types.js'
import { orgScope } from '../../scm/model.js'
import { useScmScope } from '../../scm/use-scm.js'
import {
  checkoutForProject,
  detectProjects,
  fetchProjects,
  projectForCheckout,
  type Project
} from './git-panel-load.js'
import { GitOverview } from './git/GitOverview.js'
import { GitDetail, type GitTarget } from './git/GitDetail.js'

/**
 * The Git tab: the org's checkouts (`scm` status, org scope) and one checkout's detail. It reads the same store as
 * the Diff tab, so both show the same checkouts and a push from the server refreshes both; nothing polls here.
 */
const GitPanel: Component<{ store?: ScmStore }> = (props) => {
  const store = props.store ?? scm
  const ws = () => activeWorkspace()
  const orgId = () => ws()?.orgId ?? null
  const scope = () => (orgId() ? orgScope(orgId()!) : null)
  const status = useScmScope(store, scope)
  const checkouts = () => status()?.()?.checkouts

  // The org's projects map a main checkout to the old action routes (worktrees have none)
  const [projects, setProjects] = createSignal<Project[]>([])
  const [projectsError, setProjectsError] = createSignal<string | null>(null)
  const [detecting, setDetecting] = createSignal(false)
  const loadProjects = async () => {
    const o = orgId()
    if (!o) return setProjects([])
    setProjectsError(null)
    try {
      setProjects(await fetchProjects(o))
    } catch (e) {
      setProjectsError((e as Error).message)
    }
  }
  const detect = async () => {
    const o = orgId()
    if (!o) return
    setDetecting(true)
    try {
      await detectProjects(o)
      await loadProjects()
      await store.refresh(scope()!)
    } catch (e) {
      setProjectsError((e as Error).message)
    } finally {
      setDetecting(false)
    }
  }

  // Selection: a checkout picked here, else the workspace's active project
  const [selectedId, setSelectedId] = createSignal<string | null>(null)
  createEffect(
    on(orgId, () => {
      setSelectedId(null)
      void loadProjects()
    })
  )
  const activeProject = () => {
    const pid = ws()?.activeProjectId
    return pid ? projects().find((p) => p.id === pid) : undefined
  }
  const showDetail = () => selectedId() !== null || !!ws()?.activeProjectId
  const checkout = createMemo<ScmCheckout | null>(() => {
    const list = checkouts() ?? []
    const id = selectedId()
    if (id) return list.find((c) => c.id === id) ?? null
    return checkoutForProject(list, activeProject())
  })
  const checkoutId = createMemo(() => checkout()?.id ?? null)
  const target = createMemo<GitTarget | null>(() => {
    const c = checkout()
    const o = orgId()
    const p = c && projectForCheckout(projects(), c)
    return o && p ? { orgId: o, projectId: p.id } : null
  })
  const detailName = () =>
    checkout()?.name ?? activeProject()?.name ?? ws()?.activeProjectName ?? ws()?.activeProjectId ?? ''

  const refreshAll = () => {
    const s = scope()
    if (!s) return
    if (!showDetail()) void loadProjects()
    void store.refresh(s)
  }
  const overviewError = () => projectsError() ?? (status()?.error() ? 'Failed to load projects' : null)

  return (
    <div class="flex h-full flex-col">
      <div class="flex items-center justify-between border-b border-[var(--c-border)] px-3 py-2">
        <span class="text-xs font-medium text-[var(--c-text-heading)]">Git</span>
        <button
          class="rounded border border-[var(--c-border)] bg-[var(--c-bg)] px-1.5 py-0.5 text-[10px] text-[var(--c-text-muted)]"
          onClick={refreshAll}
          title="Refresh"
        >
          ↻
        </button>
      </div>

      <div class="flex-1 overflow-auto">
        <Show when={ws()} fallback={<p class="p-3 text-xs text-[var(--c-text-muted)]">No workspace selected</p>}>
          <Show
            when={showDetail()}
            fallback={
              <GitOverview
                checkouts={checkouts()}
                loading={!!status()?.loading()}
                error={overviewError()}
                detecting={detecting()}
                onDetect={() => void detect()}
                onOpen={(c) => setSelectedId(c.id)}
              />
            }
          >
            <div class="flex flex-col gap-1 p-2">
              <div class="flex items-center gap-2 pb-1">
                <Show when={selectedId()}>
                  <button
                    class="cursor-pointer rounded border border-[var(--c-border)] bg-[var(--c-bg)] px-1.5 py-0.5 text-[10px] text-[var(--c-text-muted)]"
                    onClick={() => setSelectedId(null)}
                  >
                    ← All repos
                  </button>
                </Show>
                <span class="text-xs font-medium text-[var(--c-text-heading)]">{detailName()}</span>
              </div>
              {/* Keyed by id, not object: a re-read status brings new objects but must not reset the detail */}
              <Show
                when={checkoutId()}
                keyed
                fallback={
                  <p class="p-2 text-xs text-[var(--c-text-muted)]">
                    {!checkouts() && !status()?.error() ? 'Loading…' : 'Could not load git status'}
                  </p>
                }
              >
                {(_id) => <GitDetail store={store} scope={scope()!} checkout={checkout()!} target={target()} />}
              </Show>
            </div>
          </Show>
        </Show>
      </div>
    </div>
  )
}

export default GitPanel
