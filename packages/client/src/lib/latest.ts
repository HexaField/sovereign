// Last request wins. A view that loads on every click (open a file, show a diff) starts a request per click; an
// earlier response that comes back late must not replace the newer one.

export interface LatestToken {
  readonly id: number
  /** Aborted once a newer request begins (or on cancel): pass it to fetch. */
  readonly signal: AbortSignal
}

export interface Latest {
  /** Start a request: every earlier one becomes stale and its fetch is aborted. */
  begin(): LatestToken
  /** Whether `token` is still the newest request. */
  isCurrent(token: LatestToken): boolean
  /** Make every request in flight stale. */
  cancel(): void
}

export function createLatest(): Latest {
  let seq = 0
  let controller: AbortController | undefined
  return {
    begin() {
      controller?.abort()
      controller = new AbortController()
      return { id: ++seq, signal: controller.signal }
    },
    isCurrent: (token) => token.id === seq && !token.signal.aborted,
    cancel() {
      seq++
      controller?.abort()
      controller = undefined
    }
  }
}

/** True for the error a fetch throws when its signal aborts. */
export function isAbort(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'AbortError'
}
