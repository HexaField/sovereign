import type { Component } from 'solid-js'
import { createSignal } from 'solid-js'

/** The commit message box (always visible, VS Code style). `onCommit` resolves true when the commit went through. */
export const CommitBox: Component<{ stagedCount: number; onCommit: (message: string) => Promise<boolean> }> = (
  props
) => {
  const [message, setMessage] = createSignal('')
  const [committing, setCommitting] = createSignal(false)
  const canCommit = () => !!message().trim() && props.stagedCount > 0

  const commit = async () => {
    const msg = message().trim()
    if (!msg || !canCommit() || committing()) return
    setCommitting(true)
    try {
      if (await props.onCommit(msg)) setMessage('')
    } finally {
      setCommitting(false)
    }
  }

  return (
    <div class="flex items-start gap-1 rounded border border-[var(--c-border)] bg-[var(--c-bg)] p-1.5">
      <textarea
        class="max-h-[80px] min-h-[36px] flex-1 resize-none rounded border border-[var(--c-border)] bg-[var(--c-bg-raised,var(--c-bg))] px-1.5 py-1 font-[inherit] text-xs text-[var(--c-text)] outline-none"
        placeholder="Commit message (⌘Enter to commit)"
        value={message()}
        onInput={(e) => setMessage(e.currentTarget.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            void commit()
          }
        }}
      />
      <button
        class="shrink-0 rounded border-none px-2 py-1 text-xs leading-normal font-medium"
        classList={{
          'bg-[var(--c-accent)] text-white cursor-pointer': canCommit(),
          'bg-[var(--c-border)] text-[var(--c-text-muted)] cursor-default': !canCommit(),
          'opacity-60': committing()
        }}
        disabled={!canCommit() || committing()}
        onClick={() => void commit()}
        title="Commit (⌘Enter)"
      >
        {committing() ? '…' : '✓'}
      </button>
    </div>
  )
}
