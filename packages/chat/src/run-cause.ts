// Which agent runs the user caused. A run is user-caused when any message
// handed to the backend for it was typed or spoken in a client connection
// (`isClientOrigin`). Everything else — crons, subagent reports, wakers,
// decision resolutions, restart continuations, sessions_send, a backend
// waking itself — leaves the run a background one. Voice replies read this:
// a background run is never spoken.
//
// A run ends with its assistant turn, but backends order that turn and the
// idle status differently, and a queued message can be sent between the two:
//   - local-llm, harness: turn, then idle.
//   - Claude Code: idle (the Stop hook), then turn; when the next message was
//     sent in between, one more idle follows the turn.

import type { MessageOrigin } from '@sovereign/core'

/** The message was typed or spoken in a client connection. */
export function isClientOrigin(origin: MessageOrigin | undefined): boolean {
  return !!origin?.deviceId && (origin.modality === 'text' || origin.modality === 'voice')
}

interface Run {
  /** A user message is in the run now going. */
  user: boolean
  /** A message was sent, or the backend went busy, and nothing has closed that run. */
  open: boolean
  /** A run that went idle before its turn. `superseded`: a newer message was sent since. */
  ended?: { user: boolean; superseded: boolean }
  /** A turn just arrived: an idle before any further output belongs to that turn's run. */
  trailingIdle: boolean
}

export interface RunCauseTracker {
  /** A message is being handed to the backend. Returns the undo for a send that fails. */
  sent(threadId: string, user: boolean): () => void
  busy(threadId: string): void
  /** The backend streamed text or a work item. */
  output(threadId: string): void
  idle(threadId: string): void
  /** An assistant turn arrived: whether the user caused the run it closes. */
  turn(threadId: string): boolean
  /** The user stopped the thread: no turn is owed. */
  reset(threadId: string): void
}

export function createRunCauseTracker(): RunCauseTracker {
  const runs = new Map<string, Run>()
  function runOf(threadId: string): Run {
    let run = runs.get(threadId)
    if (!run) runs.set(threadId, (run = { user: false, open: false, trailingIdle: false }))
    return run
  }

  return {
    sent(threadId, user) {
      const run = runOf(threadId)
      const before = run.user
      run.user ||= user
      run.open = true
      if (run.ended) run.ended.superseded = true
      return () => {
        run.user = before
      }
    },
    busy(threadId) {
      runOf(threadId).open = true
    },
    output(threadId) {
      const run = runOf(threadId)
      run.trailingIdle = false
      // A newer run is producing output: the older run's turn is not coming.
      if (run.ended?.superseded) run.ended = undefined
    },
    idle(threadId) {
      const run = runOf(threadId)
      if (run.trailingIdle) {
        run.trailingIdle = false
        return
      }
      if (!run.open) return
      // A second idle with no newer message is the same run still going.
      const carried = !!run.ended && !run.ended.superseded && run.ended.user
      run.ended = { user: run.user || carried, superseded: false }
      run.user = false
      run.open = false
    },
    turn(threadId) {
      const run = runOf(threadId)
      run.trailingIdle = true
      const ended = run.ended
      if (ended) {
        run.ended = undefined
        // Superseded: the newer message's run is still open.
        if (!ended.superseded) run.open = false
        return ended.user
      }
      const user = run.user
      run.user = false
      run.open = false
      return user
    },
    reset(threadId) {
      runs.delete(threadId)
    }
  }
}
