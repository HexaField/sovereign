// A poll that pauses in a hidden tab. Each poll of a git view costs the server git runs; a tab in the background
// skips them and catches up once when it is shown again.

export interface VisibilityDoc {
  visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', fn: () => void): void
  removeEventListener(type: 'visibilitychange', fn: () => void): void
}

export interface VisiblePollOptions {
  /** Run once at start (when visible). */
  immediate?: boolean
  /** The document to watch (tests pass a fake). Default: the global document. */
  doc?: VisibilityDoc
}

/** Calls `fn` every `intervalMs` while the tab is visible, and once when it is shown again. Returns stop. */
export function startVisiblePoll(fn: () => void, intervalMs: number, opts: VisiblePollOptions = {}): () => void {
  const doc = opts.doc ?? (typeof document !== 'undefined' ? (document as VisibilityDoc) : undefined)
  const visible = () => !doc || doc.visibilityState !== 'hidden'
  const tick = () => {
    if (visible()) fn()
  }
  const onChange = () => {
    if (doc?.visibilityState === 'visible') fn()
  }
  doc?.addEventListener('visibilitychange', onChange)
  if (opts.immediate) tick()
  const timer = setInterval(tick, intervalMs)
  return () => {
    clearInterval(timer)
    doc?.removeEventListener('visibilitychange', onChange)
  }
}
