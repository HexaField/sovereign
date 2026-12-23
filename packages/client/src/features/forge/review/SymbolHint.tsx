// The hover hint of a graph symbol: its name, kind and status, then its own changed lines.

import { For, Match, Switch, type Component } from 'solid-js'
import type { DiffSymbol } from '@sovereign/graphcoder-core/contract'
import { UnifiedHunks } from '../../diff/DiffLines.js'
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
                <UnifiedHunks hunks={file.hunks} filePath={file.path} />
              </>
            )}
          </For>
        </Match>
      </Switch>
    </>
  )
}
