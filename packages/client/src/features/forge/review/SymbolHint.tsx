// The hover hint of a graph symbol: its name, kind and status, then its own changed lines, split or unified as the
// diff pane's Unified | Split switch is set.

import { For, Match, Show, Switch, type Component } from 'solid-js'
import type { DiffSymbol } from '@sovereign/graphcoder-core/contract'
import { SplitHunks, UnifiedHunks } from '../../diff/DiffLines.js'
import { diffViewMode } from '../../diff/store.js'
import type { PatchResult } from '../../graphcoder/api.js'
import { symbolDiff } from './review-model.js'

export const SymbolHint: Component<{ symbol: DiffSymbol; patch: PatchResult | undefined }> = (props) => {
  const diff = () => (props.patch?.state === 'ready' ? symbolDiff(props.patch.patch.files, props.symbol) : [])
  const failure = () => (props.patch?.state === 'failed' ? props.patch.error : undefined)
  return (
    <>
      <div class="gx-hint-head">
        <b class="font-mono">{props.symbol.name}</b>{' '}
        <span class="text-[var(--c-text-muted)]">
          {props.symbol.kind} · {props.symbol.status}
        </span>
      </div>
      <Switch>
        <Match when={failure()}>{(error) => <div class="gx-hint-note">Could not load the diff: {error()}</div>}</Match>
        <Match when={!props.patch}>
          <div class="gx-hint-note">Loading…</div>
        </Match>
        <Match when={!diff().length}>
          <div class="gx-hint-note">No changed lines to show.</div>
        </Match>
        <Match when>
          <For each={diff()}>
            {(file) => (
              <>
                <div class="gx-hint-file">{file.path}</div>
                <Show
                  when={diffViewMode() === 'split'}
                  fallback={<UnifiedHunks hunks={file.hunks} filePath={file.path} />}
                >
                  <SplitHunks hunks={file.hunks} filePath={file.path} />
                </Show>
              </>
            )}
          </For>
        </Match>
      </Switch>
    </>
  )
}
