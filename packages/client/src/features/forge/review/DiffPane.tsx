// The text diff beside the graph: the file of a picked symbol (its hunks marked
// and scrolled to), a picked file, or the code of the selected review step.

import { createEffect, createMemo, For, Match, Show, Switch, type Component } from 'solid-js'
import type { ChangeStructure, DiffSymbol } from '@sovereign/graphcoder-core/contract'
import { SplitHunks, UnifiedHunks } from '../../diff/DiffLines.js'
import { preloadHighlighter } from '../../diff/highlight.js'
import { diffViewMode } from '../../diff/store.js'
import { ViewModeToggle } from '../../diff/ViewModeToggle.js'
import { processMarkdown } from '../../../lib/markdown.js'
import type { PatchResult } from '../../graphcoder/api.js'
import {
  hunkHits,
  parsePatch,
  patchOf,
  stepFiles,
  stepHunks,
  symbolSpan,
  type PaneTarget,
  type ReviewStep,
  type StepFile
} from './review-model.js'

const muted = { color: 'var(--c-text-muted)' }

interface Section {
  path: string
  /** A step's part of the file; absent: the whole file */
  part?: StepFile
}

export interface DiffPaneProps {
  target: PaneTarget
  structure: ChangeStructure
  /** The selected step, for a step target */
  step?: ReviewStep
  patch: PatchResult | undefined
  /** The PR's page on the forge, for a diff too large to show */
  url?: string
  onClose: () => void
}

export const DiffPane: Component<DiffPaneProps> = (props) => {
  preloadHighlighter()
  let scroller!: HTMLDivElement

  const symbol = createMemo<DiffSymbol | undefined>(() => {
    const t = props.target
    return t.kind === 'symbol' ? props.structure.graph.symbols.find((s) => s.id === t.id) : undefined
  })
  const sections = createMemo<Section[]>(() => {
    const t = props.target
    if (t.kind === 'file') return [{ path: t.path }]
    if (t.kind === 'symbol') return symbol() ? [{ path: symbol()!.filePath }] : []
    return stepFiles(props.structure.units, new Set(props.step?.units)).map((part) => ({ path: part.path, part }))
  })
  const files = () => (props.patch?.state === 'ready' ? props.patch.patch.files : undefined)

  // A picked symbol: bring its first hunk to the top.
  createEffect(() => {
    props.target
    diffViewMode()
    if (!files()) return
    queueMicrotask(() => {
      const hit = scroller.querySelector<HTMLElement>('[data-hit]')
      scroller.scrollTop = hit ? Math.max(0, hit.offsetTop - 40) : 0
    })
  })

  const FileSection: Component<{ section: Section }> = (p) => {
    const text = () => patchOf(files()!, p.section.path)
    const parsed = createMemo(() => {
      const t = text()
      return typeof t === 'string' ? parsePatch(t) : undefined
    })
    const hunks = createMemo(() => {
      const d = parsed()
      if (!d) return []
      return p.section.part ? stepHunks(d.hunks, p.section.part) : d.hunks
    })
    const hits = createMemo(() => {
      const s = symbol()
      return new Set(s ? hunks().filter((h) => hunkHits(h, symbolSpan(s))) : [])
    })
    return (
      <section data-testid="diff-pane-file" data-path={p.section.path}>
        <div class="gx-file-head">
          <span class="min-w-0 break-all">
            <Show when={parsed()?.renamedFrom}>{(from) => <>{from()} → </>}</Show>
            {p.section.path}
          </span>
          <Show when={parsed()}>{(d) => <span class={`gx-tag gx-st-${d().status}`}>{d().status}</span>}</Show>
        </div>
        <Switch>
          <Match when={text() === null}>
            <div class="gx-note">
              Too large to show here.
              <Show when={props.url}>
                {(url) => (
                  <>
                    {' '}
                    <a class="underline" href={`${url()}/files`} target="_blank" rel="noopener noreferrer">
                      See the PR's files on GitHub ↗
                    </a>
                  </>
                )}
              </Show>
            </div>
          </Match>
          <Match when={text() === undefined}>
            <div class="gx-note">No text change in this file.</div>
          </Match>
          <Match when={parsed()?.binary}>
            <div class="gx-note">Binary file.</div>
          </Match>
          <Match when={parsed()}>
            <Show when={symbol() && hits().size === 0}>
              <div class="gx-note">
                No line of {symbol()!.name} (lines {symbol()!.line}–{symbol()!.endLine}) changed.
              </div>
            </Show>
            <Show when={hunks().length} fallback={<div class="gx-note">No changed lines to show.</div>}>
              <For each={hunks()}>
                {(h) => (
                  <div classList={{ 'gx-hit': hits().has(h) }} data-hit={hits().has(h) ? '' : undefined}>
                    <Show
                      when={diffViewMode() === 'split'}
                      fallback={<UnifiedHunks hunks={[h]} filePath={p.section.path} />}
                    >
                      <SplitHunks hunks={[h]} filePath={p.section.path} />
                    </Show>
                  </div>
                )}
              </For>
            </Show>
          </Match>
        </Switch>
      </section>
    )
  }

  return (
    <div class="gx-pane" data-testid="diff-pane">
      <div class="flex items-start gap-2 border-b border-[var(--c-border)] px-3 py-2">
        <div class="min-w-0 flex-1">
          <Switch>
            <Match when={symbol()}>
              {(s) => (
                <>
                  <b class="font-mono break-all">{s().name}</b>{' '}
                  <span style={muted}>
                    {s().kind} · {s().status}
                    {s().test ? ' · test code' : ''}
                  </span>
                  <Show when={s().previousSignature}>
                    {(prev) => <div class="gx-sig text-[#dc2626]">− {prev()}</div>}
                  </Show>
                  <Show when={s().signature}>
                    {(sig) => (
                      <div class="gx-sig" classList={{ 'text-[#16a34a]': !!s().previousSignature }}>
                        {s().previousSignature ? '+ ' : ''}
                        {sig()}
                      </div>
                    )}
                  </Show>
                </>
              )}
            </Match>
            <Match when={props.target.kind === 'step' && props.step}>
              {(step) => <div class="review-md" innerHTML={processMarkdown(step().text)} />}
            </Match>
            <Match when={props.target.kind === 'file'}>
              <b>File diff</b>
            </Match>
          </Switch>
        </div>
        <ViewModeToggle />
        <button
          class="shrink-0 px-1 text-lg leading-none"
          style={muted}
          onClick={props.onClose}
          aria-label="Close diff"
        >
          ×
        </button>
      </div>
      <div class="relative min-h-0 flex-1 overflow-auto font-mono" ref={scroller}>
        <Switch fallback={<div class="gx-note">Loading the diff…</div>}>
          <Match when={props.patch?.state === 'failed' && props.patch}>
            {(f) => <div class="gx-note">Could not load the diff: {f().error}</div>}
          </Match>
          <Match when={files()}>
            <Show when={sections().length} fallback={<div class="gx-note">This step names no changed code.</div>}>
              <For each={sections()}>{(section) => <FileSection section={section} />}</For>
            </Show>
          </Match>
        </Switch>
      </div>
    </div>
  )
}

export default DiffPane
