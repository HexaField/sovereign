import { createMemo, Show, For } from 'solid-js'
import { threadKey } from '../threads/store.js'
import { scm } from '../scm/index.js'
import type { ScmStore } from '../scm/store.js'
import { selectedFile, setSelectedFile, selectedCommit, setSelectedCommit } from './store.js'
import { createDiffTab, totals, viewLabel } from './diff-model.js'
import { preloadHighlighter } from './highlight.js'
import { ViewModeToggle } from './ViewModeToggle.js'
import { FileDiffBlock } from './FileDiffBlock.js'

export { pairLinesForSplit, type SplitLinePair } from './split-pairs.js'

// highlight.js token colours for the diff rows' innerHTML
const HLJS_THEME = `
  .hljs-keyword, .hljs-selector-tag { color: #c586c0; }
  .hljs-built_in { color: #4ec9b0; }
  .hljs-type, .hljs-title.class_ { color: #4ec9b0; }
  .hljs-title.function_ { color: #dcdcaa; }
  .hljs-string, .hljs-template-variable { color: #ce9178; }
  .hljs-number, .hljs-literal { color: #b5cea8; }
  .hljs-comment, .hljs-quote { color: #6a9955; font-style: italic; }
  .hljs-regexp { color: #d16969; }
  .hljs-variable, .hljs-attr { color: #9cdcfe; }
  .hljs-params { color: #9cdcfe; }
  .hljs-meta, .hljs-meta .hljs-keyword { color: #569cd6; }
  .hljs-tag { color: #808080; }
  .hljs-name, .hljs-selector-id, .hljs-selector-class { color: #569cd6; }
  .hljs-attribute { color: #9cdcfe; }
  .hljs-symbol, .hljs-bullet { color: #b5cea8; }
  .hljs-addition { color: #22c55e; }
  .hljs-deletion { color: #ef4444; }
  .hljs-operator { color: #d4d4d4; }
  .hljs-punctuation { color: #d4d4d4; }
  .hljs-property { color: #9cdcfe; }
  .hljs-title { color: #dcdcaa; }
  .hljs-section { color: #569cd6; }
  .hljs-subst { color: #d4d4d4; }
`

/**
 * The Diff tab's main view: the active checkout's changes against the picked commit (or its default), every file or
 * the one picked in the sidebar. Reads the `scm` store with the sidebar, so the two make one request per key.
 */
export function DiffContentPanel(props: { store?: ScmStore } = {}) {
  const store = props.store ?? scm
  preloadHighlighter()
  const tab = createDiffTab(store, threadKey)

  const files = createMemo(() => {
    const all = tab.changes()
    const sel = selectedFile()
    return sel ? all.filter((f) => f.path === sel) : all
  })
  const paths = createMemo(() => files().map((f) => f.path), undefined, {
    equals: (a, b) => a.length === b.length && a.every((p, i) => p === b[i])
  })
  const byPath = createMemo(() => new Map(files().map((f) => [f.path, f])))
  const stats = createMemo(() => totals(tab.changes()))
  const fileCount = () => tab.changes().length
  const loading = () => tab.loading() || (tab.changesLoading() && !tab.changesLoaded())

  return (
    <div class="flex h-full flex-col overflow-hidden bg-[var(--c-bg)]">
      <div class="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-[var(--c-border)] px-3 py-1.5">
        <Show when={selectedCommit()}>
          <span class="rounded-[10px] bg-[rgba(234,179,8,0.15)] px-2 py-0.5 font-mono text-[11px] text-[#eab308]">
            {viewLabel(selectedCommit(), tab.against())}
          </span>
        </Show>
        <ViewModeToggle />
        <div class="ml-auto flex items-center gap-2.5">
          <span class="text-[11px] text-[var(--c-text-muted)]">
            {fileCount()} file{fileCount() !== 1 ? 's' : ''}
          </span>
          <Show when={stats().additions > 0}>
            <span class="text-[11px] text-[#22c55e]">+{stats().additions}</span>
          </Show>
          <Show when={stats().deletions > 0}>
            <span class="text-[11px] text-[#ef4444]">−{stats().deletions}</span>
          </Show>
          <Show when={selectedFile() || selectedCommit()}>
            <button
              onClick={() => {
                setSelectedFile(null)
                setSelectedCommit(null)
              }}
              class="cursor-pointer rounded-md border border-[var(--c-border)] bg-[var(--c-hover-bg)] px-2 py-0.5 text-[11px] text-[var(--c-text)]"
            >
              View all
            </button>
          </Show>
        </div>
      </div>

      <div class="flex-1 overflow-auto">
        <Show when={loading()}>
          <div class="flex items-center justify-center p-10 text-[var(--c-text-muted)]">Loading…</div>
        </Show>
        <Show when={!loading() && fileCount() === 0}>
          <div class="flex flex-col items-center justify-center gap-2 p-10 text-[var(--c-text-muted)]">
            <span class="text-[32px]">∅</span>
            <span>No changes{tab.active() ? ` in ${tab.active()!.name}` : ''}</span>
          </div>
        </Show>
        <Show when={tab.active() && tab.against()}>
          <div class="font-['JetBrains_Mono','Fira_Code','Cascadia_Code',monospace]">
            {/* Keyed by path: a re-read change list brings new objects but must not remount (and re-collapse) blocks */}
            <For each={paths()}>
              {(path) => (
                <Show when={byPath().get(path)}>
                  {(change) => (
                    <FileDiffBlock
                      store={store}
                      checkout={tab.active()!.id}
                      against={tab.against()!}
                      change={change()}
                      eager={!!selectedFile()}
                    />
                  )}
                </Show>
              )}
            </For>
          </div>
        </Show>
      </div>

      <style>{HLJS_THEME}</style>
    </div>
  )
}
