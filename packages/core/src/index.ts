export * from './bus/index.js'
export * from './ws/types.js'
export { isWsMessage } from './ws/protocol.js'
export * from './agent-backend.js'
export * from './shared.js'
export * from './transcription.js'
export * from './cron.js'
export * from './session-key.js'
export * from './thread.js'
export * from './message-origin.js'
export {
  foldSystemEventsIntoWork,
  absorbFoldableTurn,
  foldableToWorkItem,
  isFoldableTurn,
  isSessionResumedMarker
} from './fold-system-events.js'
export * from './ask-user-question.js'
export * from './subagent-result.js'
export * from './forge.js'
export * from './milestones.js'
export * from './timeline.js'
export * from './agent-route.js'
export * from './model-lock.js'

/**
 * A message in the server-side queue waiting to be sent to the agent.
 *
 * State machine:
 *   queued → sending → (removed on success | failed)
 *
 * `failed` entries remain in the queue (with `error`) until the client
 * explicitly retries or cancels them.
 */
export interface QueuedMessage {
  id: string
  threadId: string
  text: string
  timestamp: number
  status: 'queued' | 'sending' | 'failed'
  error?: string
  /** Number of send attempts so far (0 = never tried). */
  attempts?: number
  /** How this message arrived (voice, AD4M mention, webhook, etc.).
   *  Used by the presence thread to choose a reply tool; absent on normal
   *  text sends. See `plans/presence-thread-spec.md`. */
  origin?: import('./message-origin.js').MessageOrigin
  /** `system` for a notice Sovereign sends itself (cron, subagent report,
   *  restart continuation): its turn is a system turn, and the client shows no
   *  user bubble while it waits. */
  synthRole?: 'user' | 'system'
  /** A newer message with the same key (same thread) replaces this one while it is still
   *  `queued`, in place. Set on PR watch CI reports, so a push's newer result supersedes
   *  an older head's report nobody has read yet. */
  replaceKey?: string
}

/**
 * SSE/WS payload broadcast whenever a thread's queue changes.
 * The client uses this to render queued+sending+failed messages as a
 * single source of truth, replacing the previous client-side optimistic queue.
 */
export interface ChatQueueSnapshot {
  threadId: string
  items: QueuedMessage[]
}
export * from './ad4m-wake.js'
