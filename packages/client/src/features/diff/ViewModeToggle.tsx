import { diffViewMode, setDiffViewMode, type DiffViewMode } from './store.js'

const button = 'cursor-pointer rounded border-none px-2 py-0.5 text-[11px] transition-all duration-150 ease-in-out'
const on = 'bg-[var(--c-accent)] font-semibold text-white'
const off = 'bg-transparent font-normal text-[var(--c-text-muted)]'

/** Unified / Split. */
export function ViewModeToggle() {
  const pick = (m: DiffViewMode) => setDiffViewMode(m)
  return (
    <div class="inline-flex items-center gap-0.5 rounded-md border border-[var(--c-border)] bg-[var(--c-bg)] p-0.5">
      <button
        onClick={() => pick('unified')}
        class={`${button} ${diffViewMode() === 'unified' ? on : off}`}
        title="Unified diff view"
      >
        Unified
      </button>
      <button
        onClick={() => pick('split')}
        class={`${button} ${diffViewMode() === 'split' ? on : off}`}
        title="Side-by-side diff view"
      >
        Split
      </button>
    </div>
  )
}
