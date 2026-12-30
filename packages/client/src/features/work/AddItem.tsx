// The Work view's Add form, under the list: take a PR or issue for the thread, by its link or owner/repo#123. A
// refusal (an author outside forge.trustedAuthors, an unknown item) shows under the form and keeps the input.

import { createSignal, Show, type Component } from 'solid-js'
import { itemsApi, type ItemsApi } from './api.js'

export const AddItem: Component<{
  threadId: string
  /** Taken, with the item's task id: the view reads the list again and opens the item */
  onAdded: (taskId: string) => void
  /** The default is the app's items routes. */
  items?: ItemsApi
}> = (props) => {
  const items = props.items ?? itemsApi
  const [input, setInput] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal('')
  async function add(e: Event): Promise<void> {
    e.preventDefault()
    const item = input().trim()
    if (!item) return
    setBusy(true)
    setFailure('')
    try {
      const taskId = await items.add(props.threadId, item)
      setInput('')
      props.onAdded(taskId)
    } catch (err) {
      setFailure((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="shrink-0 border-t border-[var(--c-border)]" data-testid="work-add">
      <form onSubmit={(e) => void add(e)} class="flex gap-2 px-3 py-2">
        <input
          aria-label="Add a GitHub item"
          placeholder="Link or owner/repo#123"
          value={input()}
          onInput={(e) => setInput(e.currentTarget.value)}
          disabled={busy()}
          class="min-h-8 min-w-0 flex-1 rounded border border-[var(--c-border)] bg-[var(--c-bg)] px-2 text-xs text-[var(--c-text)]"
        />
        <button
          type="submit"
          disabled={busy() || !input().trim()}
          class="min-h-8 cursor-pointer rounded border border-[var(--c-accent)] bg-transparent px-3 text-xs text-[var(--c-accent)]"
        >
          Add
        </button>
      </form>
      <Show when={failure()}>
        <p role="alert" class="px-3 pb-2 text-xs text-[var(--c-danger,#f85149)]">
          {failure()}
        </p>
      </Show>
    </div>
  )
}
