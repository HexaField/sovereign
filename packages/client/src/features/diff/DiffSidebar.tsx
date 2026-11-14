import { createMemo, Show } from 'solid-js'
import { threadKey } from '../threads/store.js'
import { scm } from '../scm/index.js'
import type { ScmStore } from '../scm/store.js'
import type { ScmCheckout } from '../scm/types.js'
import { checkoutLabels } from '../scm/model.js'
import {
  selectedFile,
  setSelectedFile,
  setSelectedRepo,
  selectedCommit,
  setSelectedCommit,
  invalidateGitContext,
  loadGitContext,
  pinRepoToThread,
  unpinRepoFromThread
} from './store.js'
import { createDiffTab } from './diff-model.js'
import { RepoHeader, RepoPicker } from './RepoBar.js'
import { CommitList } from './CommitList.js'
import { FileList } from './FileList.js'

/**
 * The Diff tab's sidebar: the thread's checkouts (the `scm` store, thread scope — the same entries the Git tab
 * reads), the active one's commits and its changed files.
 */
export function DiffSidebar(props: { store?: ScmStore } = {}) {
  const tab = createDiffTab(props.store ?? scm, threadKey)
  // Two checkouts with one name (`acme/.specs`, `labs/.specs`) get their parent directory in the label
  const labels = createMemo(() => checkoutLabels(tab.all()))
  const showPicker = () => tab.all().length > 1 || !!tab.pinned()

  const switchRepo = (c: ScmCheckout) => {
    setSelectedRepo(c.id)
    setSelectedFile(null)
    setSelectedCommit(null)
  }
  const handlePin = async (c: ScmCheckout) => {
    const tid = tab.threadId()
    if (!tid) return
    const current = tab.pinned()
    if (current && current.replace(/\/+$/, '') === c.path.replace(/\/+$/, '')) await unpinRepoFromThread(tid)
    else await pinRepoToThread(tid, c.path)
    // A pin changes which repos the thread shows: its status and the header's git context
    tab.refetchPinned()
    tab.refreshStatus()
    invalidateGitContext(tid)
    void loadGitContext(tid)
  }
  const selectCommit = (hash: string | null) => {
    setSelectedCommit(hash)
    setSelectedFile(null)
  }

  return (
    <div class="flex h-full flex-col overflow-hidden bg-[var(--c-bg)]">
      <Show when={tab.active()}>{(c) => <RepoHeader checkout={c()} label={labels().get(c().id) ?? c().name} />}</Show>

      <Show when={showPicker()}>
        <RepoPicker
          checkouts={tab.all()}
          labels={labels()}
          activeId={tab.active()?.id ?? null}
          pinned={tab.pinned()}
          onSelect={switchRepo}
          onPin={(c) => void handlePin(c)}
        />
      </Show>

      <div class="flex-1 overflow-auto">
        <Show when={tab.loading()}>
          <div class="p-3 text-xs text-[var(--c-text-muted)]">Loading…</div>
        </Show>
        <Show when={!tab.loading() && tab.shown().length === 0}>
          <div class="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-[var(--c-text-muted)]">
            <span class="text-2xl opacity-50">∅</span>
            <span>No git activity for this thread</span>
            <span class="text-[11px] opacity-70">Start an agent session that touches a repo</span>
          </div>
        </Show>
        <Show when={tab.commits().length > 0}>
          <CommitList commits={tab.commits()} selected={selectedCommit()} onSelect={selectCommit} />
        </Show>
        <Show when={tab.active()}>
          <FileList
            files={tab.changes()}
            loading={tab.changesLoading() && !tab.changesLoaded()}
            selected={selectedFile()}
            onSelect={setSelectedFile}
          />
        </Show>
      </div>
    </div>
  )
}
