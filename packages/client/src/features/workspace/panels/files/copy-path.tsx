// Copy a file's absolute path and say so. The tab strip, the tree and the menus all call `copyPath`;
// `PathNote` (once, in the file panel) shows the short confirmation.
import { Show, createSignal, type Component } from 'solid-js'
import { copyText } from '../../../../lib/copy-text.js'

const NOTE_MS = 1500

const [note, setNote] = createSignal<string | null>(null)
let noteTimer: ReturnType<typeof setTimeout> | undefined

/** Copy `path` to the clipboard and show "Path copied" (or that it failed) for a moment. */
export async function copyPath(path: string): Promise<boolean> {
  const ok = await copyText(path)
  setNote(ok ? 'Path copied' : "Couldn't copy path")
  clearTimeout(noteTimer)
  noteTimer = setTimeout(() => setNote(null), NOTE_MS)
  return ok
}

export const PathNote: Component = () => (
  <Show when={note()}>
    <div
      class="pointer-events-none fixed bottom-6 left-1/2 z-[1000] -translate-x-1/2 rounded-lg px-3 py-1.5 text-xs shadow-xl"
      style={{
        background: 'var(--c-menu-bg, var(--c-bg-raised))',
        color: 'var(--c-text)',
        border: '1px solid var(--c-border-strong, var(--c-border))'
      }}
      role="status"
      data-testid="path-note"
    >
      {note()}
    </div>
  </Show>
)
