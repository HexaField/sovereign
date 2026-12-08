// The Review tab of a change card: the What, Why and How of its description.

import { createMemo, For, Match, Show, Switch, type Component } from 'solid-js'
import { processMarkdown } from '../../../lib/markdown.js'
import { reviewSections } from './review-model.js'
import type { BodyResult } from './review-data.js'

const muted = { color: 'var(--c-text-muted)' }

export const ReviewTab: Component<{ body: BodyResult | undefined }> = (props) => {
  const failed = () => (props.body?.state === 'failed' ? props.body.error : undefined)
  const sections = createMemo(() => (props.body?.state === 'ready' ? reviewSections(props.body.body) : undefined))
  return (
    <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[13px]" data-testid="forge-review">
      <div class="mx-auto max-w-3xl">
        <Switch fallback={<div style={muted}>Loading…</div>}>
          <Match when={failed()}>{(e) => <div style={{ color: 'var(--c-error, #ef4444)' }}>{e()}</div>}</Match>
          <Match when={sections()}>
            {(list) => (
              <Show when={list().length} fallback={<div style={muted}>No description.</div>}>
                <For each={list()}>
                  {(s) => (
                    <section class="mb-4">
                      <h3 class="mb-1 text-[10px] font-semibold tracking-wider uppercase" style={muted}>
                        {s.title}
                      </h3>
                      <div class="review-md" innerHTML={processMarkdown(s.text)} />
                    </section>
                  )}
                </For>
              </Show>
            )}
          </Match>
        </Switch>
      </div>
    </div>
  )
}

export default ReviewTab
