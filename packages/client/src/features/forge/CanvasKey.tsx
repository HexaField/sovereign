// The canvas key: a button that opens the legend of what the canvas draws.

import { createSignal, For, Show, type Component } from 'solid-js'
import { bandFill, KEY_ENTRIES, type KeyEntry } from './canvas-key.js'

const Swatch: Component<{ e: KeyEntry }> = (p) => {
  const e = p.e
  if (e.look === 'fill') return <span class="inline-block h-2.5 w-2.5 rounded-full" style={{ background: e.color }} />
  if (e.look === 'band') return <span class="inline-block h-3 w-6 rounded-sm" style={{ background: bandFill(e) }} />
  if (e.look === 'corner')
    return (
      <span
        class="inline-block h-3 w-5 rounded-sm border"
        style={{
          'border-color': 'var(--c-border)',
          background: `linear-gradient(225deg, ${e.color} 0 30%, transparent 30%)`
        }}
      />
    )
  if (e.look === 'faded')
    return (
      <span
        class="inline-block h-3 w-5 rounded-sm border"
        style={{ 'border-color': e.color, background: e.color, opacity: 0.35, filter: 'blur(0.5px)' }}
      />
    )
  if (e.look === 'line')
    return <span class="inline-block w-5" style={{ 'border-top': `2px ${e.dash ? 'dashed' : 'solid'} ${e.color}` }} />
  return (
    <span
      class="inline-block h-3 w-5 rounded-sm"
      style={{ border: `1.5px ${e.dash ? 'dashed' : 'solid'} ${e.color}` }}
    />
  )
}

const CanvasKey: Component = () => {
  const [open, setOpen] = createSignal(false)
  return (
    <span class="relative">
      <button
        class="rounded border px-2 py-0.5"
        style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
        onClick={() => setOpen(!open())}
        title="What the canvas shows"
        data-testid="forge-key"
      >
        Key
      </button>
      <Show when={open()}>
        <div
          class="absolute top-full right-0 z-30 mt-1 w-72 rounded border p-2 text-xs shadow-xl"
          style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)', color: 'var(--c-text)' }}
          data-testid="forge-key-legend"
        >
          <For each={[...new Set(KEY_ENTRIES.map((e) => e.group))]}>
            {(group) => (
              <div class="mb-1.5">
                <div class="mb-0.5 font-semibold" style={{ color: 'var(--c-text-muted)' }}>
                  {group}
                </div>
                <For each={KEY_ENTRIES.filter((e) => e.group === group)}>
                  {(e) => (
                    <div class="flex items-center gap-2 py-0.5">
                      <Swatch e={e} />
                      <span>{e.label}</span>
                    </div>
                  )}
                </For>
              </div>
            )}
          </For>
        </div>
      </Show>
    </span>
  )
}

export default CanvasKey
