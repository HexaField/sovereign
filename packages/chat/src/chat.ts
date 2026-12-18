// Chat Module — WS proxy, session mapping, bus integration

import * as fs from 'node:fs'
import * as path from 'node:path'
import { EventEmitter } from 'node:events'
import type {
  EventBus,
  ModuleStatus,
  AgentBackend,
  AgentBackendEvents,
  QueuedMessage,
  MessageOrigin,
  TurnOrigin
} from '@sovereign/core'
import { ModelLockedError, renderOriginTag, type ModelLock } from '@sovereign/core'
import type { WsHandler } from '@sovereign/primitives'
import { createWriteThroughStore, type WriteThroughStore } from '@sovereign/primitives'
import type { ThreadManager } from '@sovereign/threads'
import { deriveSessionKey } from './derive-session-key.js'
import { createMessageQueue, type MessageQueue } from './message-queue.js'
import { createRunCauseTracker, isClientOrigin } from './run-cause.js'
import type { WorkItem } from '@sovereign/core'

/** Minimal subset of @sovereign/agent-backend ActiveSessions used by chat,
 * defined here so chat doesn't depend on agent-backend. The full interface
 * is structurally compatible. */
export interface ChatActiveSessionsHook {
  setInFlight(sessionKey: string, info: { queueId: string; promptText: string }): void
}

/** Persisted live state per thread (R1). */
interface LiveStateEntry {
  status?: string
  work?: WorkItem[]
  streamText?: string
  statusChangedAt?: number
  /** Last error seen for this thread. Survives SSE reconnect so a reload still
   *  shows the error. Cleared when the agent starts a new turn or goes idle. */
  lastError?: string
}

const LIVE_STATE_SCHEMA_VERSION = 1
const LIVE_STATE_DEBOUNCE_MS = 100

/** Chat-level event emitter — all chat events (from backend + JSONL polling) flow through here */
export type ChatEventHandler = (data: Record<string, unknown>) => void

/** Optional knobs for `handleSend` — only used by non-UI senders right now
 *  (the cron pipeline tags its injected text as a SYSTEM turn so the live
 *  chat.turn broadcast matches the role the SDK persists for it). UI sends
 *  omit this and default to `user`. */
export interface SendOptions {
  /** True: the user confirmed that this thread takes its local model from the thread that holds it.
   *  False: the caller asks the user, so a refusal goes to it alone, not into the thread. */
  takeOver?: boolean
  /** Role of the synthetic chat.turn emitted by `completeInFlight` for live
   *  SSE/WS consumers. Defaults to `'user'`. Crons pass `'system'`. */
  synthRole?: 'user' | 'system'
  /** How this message arrived — voice, AD4M, webhook, etc. Persisted on the
   *  queue and made visible to the agent via a `[presence:inbound …]`
   *  envelope when the target is the presence thread. */
  origin?: MessageOrigin
  /** When true, bypass the queue gate and send directly to the backend.
   *  The message still touches the queue (for dedup + snapshot), but gets
   *  force-sent immediately instead of waiting for the dispatch loop. */
  immediate?: boolean
  /** Who or what sent it: the origin of the turn it starts (timeline).
   *  Default: `origin` modality cron → cron, ad4m/webhook → system, any
   *  other origin → user; without an origin, `synthRole: 'system'` → system,
   *  else user. */
  via?: TurnOrigin
  /** Add the text to the thread's transcript as a user message without starting a turn
   *  (and without queueing): context for the next turn. The backend must support it. */
  contextOnly?: boolean
  /** A still-queued message of this thread with the same key is replaced by this one, in place. */
  replaceKey?: string
}

/** A send's turn origin, from its options. */
export function viaOf(opts?: SendOptions): TurnOrigin {
  if (opts?.via) return opts.via
  const modality = opts?.origin?.modality
  if (modality === 'cron') return 'cron'
  if (modality === 'ad4m' || modality === 'webhook') return 'system'
  if (modality) return 'user'
  return opts?.synthRole === 'system' ? 'system' : 'user'
}

const PREVIEW_CHARS = 200
const previewOf = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS)

export interface ChatModule {
  status(): ModuleStatus
  handleSend(
    threadId: string,
    text: string,
    attachments?: import('@sovereign/core').Attachment[],
    opts?: SendOptions
  ): Promise<void>
  handleAbort(threadId: string): Promise<void>
  handleHistory(threadId: string, deviceId: string): Promise<void>
  handleFullHistory(threadId: string, deviceId: string): Promise<void>
  handleSessionCreate(label?: string): Promise<{ threadId: string; sessionKey: string }>
  getSessionKeyForThread(threadId: string): string | undefined
  getThreadKeyForSession(sessionKey: string): string | undefined
  loadMapping(): void
  /** Chat-level event emitter for SSE subscriptions. Events have threadId resolved. */
  chatEvents: EventEmitter
  /** Get cached live state for a thread (for SSE replay on connect) */
  getLiveState(threadId: string): { status?: string; work?: any[]; streamText?: string; lastError?: string }
  /** Ensure the JSONL poll is running for a thread — call when SSE connects */
  ensurePolling(threadId: string, forceStatus?: string): void
  /** Track SSE client connect/disconnect for a thread */
  trackSSEClient(threadId: string): void
  untrackSSEClient(threadId: string): void
  /** Resolve a threadId to a sessionKey, creating mapping if needed */
  resolveSessionKey(threadId: string): string
  /** Current snapshot of the server-side outbound queue for a thread. */
  getQueueSnapshot(threadId: string): QueuedMessage[]
  /** Cancel a queued or failed message by id. No-op for in-flight messages. */
  cancelQueued(id: string): boolean
  /** Re-enqueue a previously-failed message, putting it back to head of queue. */
  retryQueued(id: string): boolean
  /** Force-send a queued/failed message immediately, bypassing the queue gate.
   *  For Claude Code this injects mid-turn via the live InputPump; for local-llm
   *  it appends to the backend's internal pending queue. */
  forceSend(id: string): Promise<boolean>
  /** Internal: the underlying queue (exposed for routes/tests; do not mutate from outside). */
  messageQueue: MessageQueue
  /** Synchronously flush all file-backed state. Called on shutdown (R5). */
  flushState(): void
  /**
   * Inject an assistant turn produced outside the SDK (e.g. by
   * `presence_reply_text`). Runs the full turn lifecycle: WS broadcast,
   * chatEvents emit, bus `chat.turn.completed`, `threadManager.touch`,
   * and idle-status synthesis. The turn lives only in the event stream
   * — the SDK's session JSONL remains untouched.
   */
  injectExternalTurn(threadId: string, content: string): void
}

export function createChatModule(
  bus: EventBus,
  backend: AgentBackend,
  threadManager: ThreadManager,
  options?: {
    dataDir?: string
    wsHandler?: WsHandler
    activeSessions?: ChatActiveSessionsHook
    /** One thread per local model: a blocked thread starts no turn here, and keeps its queue. */
    modelLock?: ModelLock
  }
): ChatModule {
  const modelLock = options?.modelLock
  const dataDir = options?.dataDir ?? '.'
  const wsHandler = options?.wsHandler
  const activeSessionsHook = options?.activeSessions

  // Chat-level event emitter — SSE endpoint subscribes to this
  const chatEvents = new EventEmitter()
  chatEvents.setMaxListeners(100) // support many SSE connections

  // Bidirectional mapping: threadId <-> sessionKey
  const threadToSession = new Map<string, string>()
  const sessionToThread = new Map<string, string>()

  const mappingPath = path.join(dataDir, 'chat', 'session-map.json')

  function persistMapping(): void {
    const dir = path.dirname(mappingPath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    const data = JSON.stringify(Object.fromEntries(threadToSession))
    const tmpPath = mappingPath + '.tmp'
    fs.writeFileSync(tmpPath, data)
    fs.renameSync(tmpPath, mappingPath)
  }

  function loadMapping(): void {
    try {
      const data = fs.readFileSync(mappingPath, 'utf-8')
      const obj = JSON.parse(data) as Record<string, string>
      for (const [tk, sk] of Object.entries(obj)) {
        threadToSession.set(tk, sk)
        sessionToThread.set(sk, tk)
      }
    } catch {
      // No file or invalid — start empty
    }
  }

  // Load on creation
  loadMapping()

  // ── Outbound message queue (Sovereign-owned) ─────────────────────
  // The queue is the single source of truth for a user's pending sends.
  // handleSend enqueues; the dispatch loop calls backend.sendMessage exactly
  // when the agent is idle for that thread. Clients render queued/sending/
  // failed entries directly from the queue snapshot (no separate optimistic
  // queue lives on the client).
  const messageQueue = createMessageQueue(dataDir)

  // Transient sidecar for file attachments. Keyed by queue item id.
  // Attachments are binary — persisting them in the queue's JSON files would
  // be prohibitively large. Instead we hold them in memory alongside the queue
  // item and pass them to backend.sendMessage at dispatch time. If the server
  // restarts while an attachment-bearing item is queued, the text still sends
  // (queue persists to disk) but the binary is lost — same as before this fix.
  const attachmentSidecar = new Map<string, import('@sovereign/core').Attachment[]>() // queue item id → attachments

  /** Threads with an in-flight send (queue head is in 'sending' status, agent
   * is processing). Used so dispatcher does not double-send while an
   * adapter+agent are mid-turn. */
  const inFlightByThread = new Map<string, string>() // threadId -> queue id

  // ── Turns, for the timeline: `chat.turn.started` when a thread's turn
  // begins (its queued message is dispatched, or the backend goes busy on
  // its own), `chat.turn.ended` at the idle that closes it. Each carries the
  // turn's origin: the dispatched message's `via`, a `chat.message.injected`
  // (sessions_send) waiting for the session, else system (a resume). Only
  // threads count: a subagent's session has its own lifecycle events. ──
  const viaById = new Map<string, TurnOrigin>() // queue id -> origin
  const openTurns = new Map<string, { startedAt: number; via: TurnOrigin; queueId?: string }>()
  const injectedVia = new Map<string, { via: TurnOrigin; preview?: string }>()
  /** A queued message being handed to the backend: its turn, should the backend go busy first. */
  const dispatching = new Map<
    string,
    { via: TurnOrigin; modality?: string; preview?: string; queueId?: string; opened?: boolean }
  >()

  /** Whether the user caused each thread's run: `chat.turn.completed` carries it. */
  const runCause = createRunCauseTracker()

  // ── Thread activity. A thread's `lastActivity` moves for a message sent to
  // it and for what its agent's run produces: work items, streamed text, a
  // reply. Status events, system turns (resume notices, restart
  // continuations) and settings changes are not activity. ──
  function touchThread(threadId: string, at?: number): void {
    try {
      threadManager.touch(threadId, at)
    } catch {
      /* the registry write failed: never lose the event over a timestamp */
    }
  }

  /** A run's output arrives in bursts: record it at most once per interval. */
  const OUTPUT_TOUCH_INTERVAL_MS = 15_000
  function noteOutput(threadId: string, at: number = Date.now()): void {
    const last = threadManager.get(threadId)?.lastActivity ?? 0
    if (at - last >= OUTPUT_TOUCH_INTERVAL_MS) touchThread(threadId, at)
  }

  /** The backend went busy: open the turn, with whatever set it going. */
  function noteBusy(threadId: string): void {
    if (openTurns.has(threadId)) return
    const sending = dispatching.get(threadId)
    dispatching.delete(threadId)
    if (sending) sending.opened = true
    const start = sending ?? injectedVia.get(threadId)
    openTurn(threadId, start?.via ?? 'system', start ?? {})
  }

  function openTurn(
    threadId: string,
    via: TurnOrigin,
    extra: { modality?: string; preview?: string; queueId?: string } = {}
  ): void {
    if (openTurns.has(threadId) || !threadManager.get(threadId)) return
    injectedVia.delete(threadId)
    openTurns.set(threadId, { startedAt: Date.now(), via, ...(extra.queueId ? { queueId: extra.queueId } : {}) })
    bus.emit({
      type: 'chat.turn.started',
      timestamp: new Date().toISOString(),
      source: 'chat',
      payload: {
        threadId,
        via,
        ...(extra.modality ? { modality: extra.modality } : {}),
        ...(extra.preview ? { preview: extra.preview } : {}),
        ...(extra.queueId ? { queueId: extra.queueId } : {})
      }
    })
  }

  function closeTurn(threadId: string, reason?: 'stuck'): void {
    const turn = openTurns.get(threadId)
    if (!turn) return
    openTurns.delete(threadId)
    bus.emit({
      type: 'chat.turn.ended',
      timestamp: new Date().toISOString(),
      source: 'chat',
      payload: {
        threadId,
        via: turn.via,
        durationMs: Date.now() - turn.startedAt,
        ...(turn.queueId ? { queueId: turn.queueId } : {}),
        ...(reason ? { reason } : {})
      }
    })
  }

  bus.on('chat.message.injected', (event) => {
    const p = event.payload as { sessionKey?: string; threadId?: string; via?: TurnOrigin; preview?: string }
    const key = p.threadId ?? p.sessionKey
    if (!key) return
    const threadId = sessionToThread.get(key) ?? key
    injectedVia.set(threadId, { via: p.via ?? 'agent', ...(p.preview ? { preview: previewOf(p.preview) } : {}) })
  })

  function emitQueueSnapshot(threadId: string): void {
    const items = messageQueue.snapshot(threadId)
    const payload = { threadId, items }
    if (wsHandler) {
      wsHandler.broadcastToChannel('chat', { type: 'chat.queue', ...payload })
    }
    chatEvents.emit('chat.queue', payload)
  }

  // Any queue mutation re-broadcasts the affected thread's snapshot. Clients
  // are declarative — they trust whatever they last saw on `chat.queue`.
  messageQueue.onChange((change) => {
    emitQueueSnapshot(change.threadId)
  })

  /** What the backend receives: the message, tagged with how it arrived. A
   *  message typed in a client goes as written: it is the plain case, and a tag
   *  would hide a leading slash command. */
  function taggedText(threadId: string, text: string, origin: MessageOrigin | undefined): string {
    if (!origin || (origin.modality === 'text' && isClientOrigin(origin))) return text
    // The INTERNAL presence thread gets a `[presence:inbound …]` envelope so the
    // agent sees the origin. The gateway thread is a normal chat surface and gets
    // no envelope. See plans/presence-thread-spec.md (R2). (A task-event digest
    // was once prepended here too; it cost tokens on every message and drove
    // nothing.)
    if (threadManager.get(threadId)?.presence === 'internal') {
      return `[presence:inbound ${renderOriginTag(origin)}]\n${text}`
    }
    // Non-internal threads skip the full presence envelope — a one-word modality
    // tag gives the agent the same origin hint without spending context on
    // deviceId or routing fields a normal chat reply never needs. A device name
    // turns a raw connection id into something the agent can reference directly
    // ("your phone" beats "device k7xqf3m9b2"). The wsHandler map holds the name
    // announced on this exact live connection; origin.deviceName (sent alongside
    // the HTTP send) covers the rare race where that announcement hasn't landed.
    const deviceName = (origin.deviceId && wsHandler?.getDeviceName(origin.deviceId)) || origin.deviceName
    return `[${deviceName ? `${origin.modality}:${deviceName}` : origin.modality}]\n${text}`
  }

  /**
   * The backend took a queued message. The synthetic turn puts it in the
   * conversation (the JSONL history is the authoritative record), then the item
   * leaves the queue — in that order, so a client sees the turn before the empty
   * queue — and `chat.message.sent` reports it to everything else.
   */
  function delivered(item: QueuedMessage, via: TurnOrigin): void {
    const { id, threadId, text, origin } = item
    attachmentSidecar.delete(id)
    const turnPayload = {
      role: item.synthRole ?? ('user' as const),
      content: text,
      timestamp: item.timestamp,
      workItems: [],
      thinkingBlocks: [],
      ...(origin ? { origin: { modality: origin.modality } } : {})
    }
    if (wsHandler) {
      wsHandler.broadcastToChannel('chat', { type: 'chat.turn', threadId, turn: turnPayload })
    }
    chatEvents.emit('chat.turn', { threadId, turn: turnPayload })
    messageQueue.removeSent(id)

    const sentAt = Date.now()
    const sentPayload = { threadId, text, timestamp: sentAt, queueId: id, via, ...(origin ? { origin } : {}) }
    bus.emit({
      type: 'chat.message.sent',
      timestamp: new Date(sentAt).toISOString(),
      source: 'chat',
      payload: sentPayload
    })
    chatEvents.emit('chat.message.sent', sentPayload)
  }

  /** A queued message the backend refused: it stays in the queue, failed, to retry or cancel. */
  function refused(item: QueuedMessage, err: unknown): void {
    const errMsg = err instanceof Error ? err.message : String(err)
    console.error(`[chat] queue send failed for ${item.threadId} (${item.id}): ${errMsg}`)
    messageQueue.markFailed(item.id, errMsg)
    // Surface the error to clients via chat.error too — keeps existing UI behaviour.
    const errorData = { threadId: item.threadId, error: errMsg, retryAfterMs: 5000 }
    if (wsHandler) {
      wsHandler.broadcastToChannel('chat', { type: 'chat.error', ...errorData })
    }
    chatEvents.emit('chat.error', errorData)
  }

  /** Attempt to send the head of the queue for a thread if no send is
   * already in flight and the head is in 'queued' status. */
  async function pumpQueue(threadId: string): Promise<void> {
    if (inFlightByThread.has(threadId)) return
    const head = messageQueue.peek(threadId)
    if (!head || head.status !== 'queued') return
    // Another thread holds the model: the message stays queued until the lock moves.
    if (modelLock?.blocked(threadId)) return

    let sessionKey = threadToSession.get(threadId)
    if (!sessionKey) {
      sessionKey = deriveSessionKey(threadId)
      setMapping(threadId, sessionKey)
    }

    inFlightByThread.set(threadId, head.id)
    messageQueue.markSending(head.id)
    // Record the in-flight prompt on the liveness index so Tier 1 resume
    // can correlate the queue head with the active session after a restart.
    activeSessionsHook?.setInFlight(sessionKey, { queueId: head.id, promptText: head.text })

    const textToSend = taggedText(threadId, head.text, head.origin)

    // Retrieve and consume any file attachments stored for this queue item.
    // Only splice the third argument in when there are actual buffers — the
    // backend's sendMessage signature is (key, text, attachments?) and tests
    // that assert on call arity must not see a spurious `undefined` third arg.
    const queuedAttachments = attachmentSidecar.get(head.id)

    // The turn this send starts: the backend may report busy before sendMessage resolves.
    const via = viaById.get(head.id) ?? viaOf(head.origin ? { origin: head.origin } : undefined)
    viaById.delete(head.id)
    const turnStart: { via: TurnOrigin; modality?: string; preview?: string; queueId?: string; opened?: boolean } = {
      via,
      modality: head.origin?.modality,
      preview: previewOf(head.text),
      queueId: head.id
    }
    dispatching.set(threadId, turnStart)
    const unsent = runCause.sent(threadId, isClientOrigin(head.origin))

    try {
      await backend.sendMessage(
        sessionKey,
        textToSend,
        ...(queuedAttachments?.length ? [queuedAttachments] : ([] as []))
      )
    } catch (err) {
      dispatching.delete(threadId)
      unsent()
      inFlightByThread.delete(threadId)
      refused(head, err)
      return
    }

    delivered(head, via)
    // Unless the backend's busy status already opened it (and maybe closed it).
    if (dispatching.get(threadId) === turnStart) dispatching.delete(threadId)
    if (!turnStart.opened) openTurn(threadId, via, turnStart)

    // If the agent already went idle while we awaited sendMessage
    // (completeInFlight cleared the gate), pump the next queued item.
    if (!inFlightByThread.has(threadId)) {
      void pumpQueue(threadId)
    }
  }

  /** Agent finished a turn — clear the in-flight gate so the next queued
   *  message can dispatch. The queue item itself was already removed by
   *  pumpQueue when the backend accepted the send; this just unblocks
   *  the next dispatch cycle. The gate does not know which turn ended, and
   *  the next message takes it at once, so call this once per turn: at the
   *  backend's `idle`, which follows the reply. A `chat.turn` is no end —
   *  system turns arrive mid-run. */
  function completeInFlight(threadId: string): void {
    if (!inFlightByThread.has(threadId)) return
    inFlightByThread.delete(threadId)
    void pumpQueue(threadId)
  }

  // Reclaim queue heads left in 'sending' state by a previous process (crash
  // or restart killed the in-flight backend subprocess; on-disk status was
  // never advanced). The new process has no in-memory ownership of these,
  // so pumpQueue would otherwise skip them forever. Reset to 'queued' and
  // pump each affected thread once.
  //
  // Cap at MAX_REQUEUE_ATTEMPTS. Without a cap, a message that keeps timing
  // out (e.g. SDK resume hanging on a huge JSONL) gets replayed on every
  // daemon restart — the user observes the same prompt firing 3+ times.
  // After the cap, mark the message 'failed' so the user can retry or
  // cancel explicitly from the UI rather than silently looping.
  const MAX_REQUEUE_ATTEMPTS = 3
  for (const [threadId, items] of messageQueue.getAllQueues()) {
    const head = items[0]
    if (!head || head.status !== 'sending') continue
    const attempts = head.attempts ?? 0
    if (attempts >= MAX_REQUEUE_ATTEMPTS) {
      console.log(
        `[chat] orphaned 'sending' queue head on ${threadId} (${head.id}, attempts=${attempts}) — exceeded max requeue, marking failed`
      )
      messageQueue.markFailed(
        head.id,
        `Backend did not complete after ${attempts} attempts. Retry or cancel from the UI.`
      )
      continue
    }
    console.log(`[chat] orphaned 'sending' queue head on ${threadId} (${head.id}, attempts=${attempts}) — requeuing`)
    if (messageQueue.markQueued(head.id)) {
      void pumpQueue(threadId)
    }
  }

  // Deduplicate rapid duplicate user sends (same text within window)
  const recentUserSends = new Map<string, { text: string; ts: number }>()
  const USER_DEDUP_WINDOW_MS = 4000

  // Track when status last changed — for stuck-status recovery.
  // 30 min covers slow SDK resumes of large JSONLs (the neural-net thread's
  // ~98 MB session can take several minutes just to rehydrate). A shorter
  // timeout (5 min was previous default) force-resets to idle mid-resume,
  // which then races with orphan-reclaim and produces duplicate replays.
  const statusChangedAt = new Map<string, number>()
  // Last backend event of any kind per thread. A turn counts as stuck only
  // after this long with no events at all: a long build, test run or
  // subagent keeps emitting tool calls and must not be cut off.
  const lastActivityAt = new Map<string, number>()
  const STUCK_STATUS_TIMEOUT_MS = 30 * 60 * 1000 // 30 minutes of silence

  // Periodic check: if any non-idle thread has been silent for too long, reset to idle
  setInterval(() => {
    const now = Date.now()
    for (const [threadId, changedAt] of statusChangedAt) {
      const status = currentStatus.get(threadId)
      const quietSince = Math.max(changedAt, lastActivityAt.get(threadId) ?? 0)
      if (status && status !== 'idle' && now - quietSince > STUCK_STATUS_TIMEOUT_MS) {
        console.log(
          `[chat] stuck status recovery: ${threadId} was '${status}' with no events for ${Math.round((now - quietSince) / 1000)}s, resetting to idle`
        )
        currentStatus.set(threadId, 'idle')
        statusChangedAt.set(threadId, now)
        persistLiveState(threadId)
        stopJsonlPoll(threadId)
        closeTurn(threadId, 'stuck')
        runCause.reset(threadId)
        // Broadcast the status change to clients
        if (wsHandler) {
          wsHandler.broadcastToChannel('chat', { type: 'chat.status', threadId, status: 'idle' })
        }
        chatEvents.emit('chat.status', { threadId, status: 'idle' })

        // Abort the backend so state.processing resets and new sends can flow
        // through. Without this, the local-llm drainQueue keeps its
        // state.processing=true flag set and silently drops every subsequent
        // sendMessage on that session.
        const stuckSessionKey = threadToSession.get(threadId)
        if (stuckSessionKey) {
          void backend.abort(stuckSessionKey)
        }

        // Clear the chat-layer in-flight gate so pumpQueue can dispatch
        // any messages that arrived while the turn was stuck.
        completeInFlight(threadId)

        // Surface a visible error so the thread doesn't appear silently
        // abandoned. The user can send a new message to continue.
        const stuckSecs = Math.round((now - quietSince) / 1000)
        const errorData = {
          threadId,
          error: `Agent was unresponsive for ${stuckSecs}s — turn abandoned. Send a new message to continue.`,
          retryAfterMs: 0
        }
        if (wsHandler) {
          wsHandler.broadcastToChannel('chat', { type: 'chat.error', ...errorData })
        }
        chatEvents.emit('chat.error', errorData)
      }
    }
  }, 30_000) // Check every 30s

  function setMapping(threadId: string, sessionKey: string): void {
    if (!threadId || !sessionKey) return // Never store empty mappings
    threadToSession.set(threadId, sessionKey)
    sessionToThread.set(sessionKey, threadId)
    persistMapping()
  }

  // --- Live state cache for replay on reconnect ---
  // Backed by `<dataDir>/chat/live-state/<encodedThreadId>.json` so resume
  // sees the same view as live operation (R1). The in-memory Maps are caches
  // over the file; on boot they're rehydrated from disk.
  const liveStateStore: WriteThroughStore<LiveStateEntry> = createWriteThroughStore<LiveStateEntry>({
    dirPath: path.join(dataDir, 'chat', 'live-state'),
    version: LIVE_STATE_SCHEMA_VERSION,
    debounceMs: LIVE_STATE_DEBOUNCE_MS,
    label: 'chat-live-state'
  })
  const currentStatus = new Map<string, string>()
  // Threads whose idle has been announced with no activity since — by the
  // backend, or by the idle synthesized for an assistant turn (below).
  // Backends send their idle after the final assistant turn, so it repeats the
  // synthesized one; clients should hear it once. A second idle in the same
  // quiet spell still updates live state but is not re-sent.
  const idleAnnounced = new Set<string>()
  const currentWork = new Map<string, any[]>()
  const currentStreamText = new Map<string, string>()
  const currentError = new Map<string, string>()

  // Hydrate the in-memory caches from disk on boot.
  for (const { key, value } of liveStateStore.entries()) {
    if (value.status) currentStatus.set(key, value.status)
    if (value.work) currentWork.set(key, value.work)
    if (value.streamText) currentStreamText.set(key, value.streamText)
    if (value.statusChangedAt) statusChangedAt.set(key, value.statusChangedAt)
    if (value.lastError) currentError.set(key, value.lastError)
  }

  function persistLiveState(threadId: string): void {
    const status = currentStatus.get(threadId)
    const work = currentWork.get(threadId)
    const streamText = currentStreamText.get(threadId)
    const changedAt = statusChangedAt.get(threadId)
    const lastError = currentError.get(threadId)
    // No active state for this thread — remove the per-thread file so the
    // directory mirrors `currently-non-idle` semantics. Keep the file when an
    // error exists so the banner survives a page reload (via SSE replay).
    if (!status && (!work || work.length === 0) && !streamText && !lastError) {
      liveStateStore.remove(threadId)
      return
    }
    liveStateStore.set(threadId, {
      status,
      work,
      streamText,
      statusChangedAt: changedAt,
      lastError
    })
  }

  // Proxy backend events to WS subscribers
  const backendEvents: (keyof AgentBackendEvents)[] = [
    'chat.stream',
    'chat.turn',
    'chat.status',
    'chat.work',
    'chat.compacting',
    'chat.error',
    'session.info',
    // Subagent lifecycle — forwarded so the header dropdown can refetch its
    // active-subagents list when one finishes (otherwise finished subagents
    // accumulate visually until the user closes + reopens the dropdown).
    'subagent.spawned',
    'subagent.completed',
    'subagent.failed'
  ]

  /** The thread a session key belongs to: the mapping, else a thread whose id is the key. */
  const threadOfKey = (key: string): string | undefined =>
    sessionToThread.get(key) ?? (threadManager.get(key) ? key : undefined)

  for (const eventName of backendEvents) {
    backend.on(eventName, (data: Record<string, unknown>) => {
      const sessionKey = data.sessionKey as string | undefined
      // Unmapped sessions count too: sessions_send reaches a thread's agent without this queue.
      const threadId = sessionKey ? threadOfKey(sessionKey) : undefined
      // Subagent lifecycle events name the parent session instead.
      const activeThread =
        threadId ?? (typeof data.parentKey === 'string' ? sessionToThread.get(data.parentKey) : undefined)
      if (activeThread) lastActivityAt.set(activeThread, Date.now())
      // Activity ends a quiet spell, so the next idle carries news. The
      // assistant turn does not: it reports the work the idle closes.
      const isAssistantTurn =
        eventName === 'chat.turn' && (data.turn as { role?: string } | undefined)?.role === 'assistant'
      if (threadId && eventName !== 'chat.status' && !isAssistantTurn) idleAnnounced.delete(threadId)
      const userCaused = !!threadId && isAssistantTurn && runCause.turn(threadId)

      // Cache live state per thread for replay on reconnect
      if (threadId) {
        if (eventName === 'chat.status') {
          currentStatus.set(threadId, data.status as string)
          if (data.status !== 'idle') idleAnnounced.delete(threadId)
          statusChangedAt.set(threadId, Date.now())
          persistLiveState(threadId)
          if (data.status === 'idle') {
            // Before completeInFlight, which sends the next message.
            runCause.idle(threadId)
            closeTurn(threadId)
            stopJsonlPoll(threadId)
            // Agent finished a turn — clear any in-flight queue entry for this
            // thread (we've now seen the result hit our state) and try to send
            // the next queued message.
            completeInFlight(threadId)
          } else {
            runCause.busy(threadId)
            noteBusy(threadId)
          }
          if (data.status === 'working' || data.status === 'thinking') {
            // Start polling JSONL for tool calls since gateway WS doesn't stream them
            const sessionKey2 = threadToSession.get(threadId) ?? deriveSessionKey(threadId)
            startJsonlPoll(threadId, sessionKey2)
          }
        } else if (eventName === 'chat.work') {
          runCause.output(threadId)
          noteOutput(threadId, (data.work as { timestamp?: number } | undefined)?.timestamp)
          const items = currentWork.get(threadId) ?? []
          items.push(data.work)
          // Cap accumulated work items to prevent unbounded growth during long agent runs
          if (items.length > 200) items.splice(0, items.length - 200)
          currentWork.set(threadId, items)
          // Clear accumulated stream text when a tool call arrives —
          // the text before the tool call was captured as a thinking item
          if ((data.work as any)?.type === 'tool_call') {
            currentStreamText.delete(threadId)
          }
          persistLiveState(threadId)
          // Forward to the EventBus so repo-tracking and other bus listeners receive tool calls
          bus.emit({
            type: 'chat.work',
            timestamp: new Date().toISOString(),
            source: 'chat',
            payload: { sessionKey, threadId, work: data.work }
          })
        } else if (eventName === 'chat.stream') {
          runCause.output(threadId)
          noteOutput(threadId)
          const prev = currentStreamText.get(threadId) ?? ''
          currentStreamText.set(threadId, prev + (data.text as string))
          persistLiveState(threadId)
        } else if (eventName === 'chat.turn') {
          // Turn complete — clear cached state and invalidate history cache
          currentStatus.delete(threadId)
          statusChangedAt.delete(threadId)
          currentWork.delete(threadId)
          currentStreamText.delete(threadId)
          persistLiveState(threadId)
          // The reply's own time: a turn delivered late is not new activity.
          if (isAssistantTurn) touchThread(threadId, (data.turn as { timestamp?: number }).timestamp)
          // Synthesize an idle for assistant turns so the UI converges to
          // idle without waiting on the backend's own — unless one was
          // already announced for this quiet spell. User turns (the synthetic
          // ones we generate for queued sends) must NOT trigger this, or the
          // "Thinking…" indicator gets stomped the moment the user message
          // appears.
          if (isAssistantTurn && !idleAnnounced.has(threadId)) {
            // Don't re-cache status — the live state map mirrors
            // currently-non-idle work, and idle is the absence of work.
            // Replaying an "idle" status on SSE reconnect just churns
            // the client without telling it anything new.
            const idleData = { sessionKey, threadId, status: 'idle' }
            idleAnnounced.add(threadId)
            closeTurn(threadId)
            if (wsHandler) {
              wsHandler.broadcastToChannel('chat', { type: 'chat.status', ...idleData })
            }
            chatEvents.emit('chat.status', idleData)
            stopJsonlPoll(threadId)
          }
        }
      }

      // Map WS message type
      const wsType = eventName === 'session.info' ? 'chat.session.info' : eventName

      // Subagent lifecycle events carry `parentKey` not `sessionKey`. The
      // header dropdown's refetch trigger only needs to know "something
      // changed" — broadcast unconditionally so the client can react even
      // when the parent thread mapping is missing (e.g. a subagent of a
      // subagent whose root hasn't been bound).
      const isSubagentEvent =
        eventName === 'subagent.spawned' || eventName === 'subagent.completed' || eventName === 'subagent.failed'

      // session.info carries full history — never broadcast to all clients.
      // It serves as a directed response to chat.history.full requests
      // (via handleFullHistory → sendTo), so broadcasting it causes every
      // tab to replace its turns with the new session's history.
      const repeatIdle =
        eventName === 'chat.status' && data.status === 'idle' && !!threadId && idleAnnounced.has(threadId)
      if (eventName === 'chat.status' && data.status === 'idle' && threadId) idleAnnounced.add(threadId)
      const skipBroadcast = eventName === 'session.info' || repeatIdle

      if (wsHandler && !skipBroadcast && (threadId || isSubagentEvent)) {
        wsHandler.broadcastToChannel('chat', {
          type: wsType,
          ...data,
          ...(threadId ? { threadId } : {})
        })
      }

      // Emit on chat-level emitter for SSE subscribers
      if (!repeatIdle && (threadId || isSubagentEvent)) {
        chatEvents.emit(wsType, { ...data, ...(threadId ? { threadId } : {}) })
      }

      // Emit bus event for chat.turn
      if (eventName === 'chat.turn' && threadId) {
        bus.emit({
          type: 'chat.turn.completed',
          timestamp: new Date().toISOString(),
          source: 'chat',
          payload: { threadId, turn: data.turn, userCaused }
        })
      }

      // A compaction finished (the timeline's line).
      if (eventName === 'chat.compacting' && threadId && data.active === false) {
        bus.emit({ type: 'chat.compacted', timestamp: new Date().toISOString(), source: 'chat', payload: { threadId } })
      }

      // Subagent lifecycle on the bus, named by the parent thread. The
      // result text and parent message stay off it: they reach the parent
      // through its queue.
      if (isSubagentEvent) emitSubagent(eventName, data)
    })
  }

  const subagentLabels = new Map<string, string>() // childKey -> label
  function emitSubagent(type: string, data: Record<string, unknown>): void {
    const parentKey = typeof data.parentKey === 'string' ? data.parentKey : undefined
    const childKey = typeof data.childKey === 'string' ? data.childKey : undefined
    if (!childKey) return
    const threadId = parentKey ? threadOfKey(parentKey) : undefined
    if (type === 'subagent.spawned' && typeof data.label === 'string') subagentLabels.set(childKey, data.label)
    const label = (typeof data.label === 'string' ? data.label : undefined) ?? subagentLabels.get(childKey)
    if (type !== 'subagent.spawned') subagentLabels.delete(childKey)
    const pick = (k: string) => (data[k] !== undefined ? { [k]: data[k] } : {})
    bus.emit({
      type,
      timestamp: new Date().toISOString(),
      source: 'chat',
      payload: {
        ...(threadId ? { threadId } : {}),
        ...(parentKey ? { parentKey } : {}),
        childKey,
        ...(label ? { label } : {}),
        ...(type === 'subagent.spawned' ? pick('task') : {}),
        ...(type === 'subagent.completed' ? pick('durationMs') : {}),
        ...(type === 'subagent.failed' ? { ...pick('error'), ...pick('ended'), ...pick('durationMs') } : {})
      }
    })
  }

  // ── Persistent error state — survives SSE reconnect ──────────────────
  // chat.error events arrive from two sources:
  //   1. Backend errors forwarded through the backend.on loop above (which
  //      sets threadId via sessionToThread lookup).
  //   2. Stuck-status recovery (emitted directly on chatEvents with threadId).
  // Handle both by listening on chatEvents, the common exit point for both.
  chatEvents.on('chat.error', (data: Record<string, unknown>) => {
    const threadId = data.threadId as string | undefined
    if (!threadId) return
    const error = data.error as string | undefined
    if (!error) return
    currentError.set(threadId, error)
    persistLiveState(threadId)
  })

  // Clear the persisted error when the agent goes idle or a new turn arrives.
  // These events come from both the backend.on loop and direct chatEvents.emit
  // calls (e.g. the stuck-status reset emits 'idle' directly on chatEvents).
  chatEvents.on('chat.status', (data: Record<string, unknown>) => {
    if (data.status !== 'idle') return
    const threadId = data.threadId as string | undefined
    if (!threadId || !currentError.has(threadId)) return
    currentError.delete(threadId)
    persistLiveState(threadId)
  })

  chatEvents.on('chat.turn', (data: Record<string, unknown>) => {
    const turn = data.turn as { role?: string } | undefined
    if (turn?.role !== 'assistant') return
    const threadId = data.threadId as string | undefined
    if (!threadId || !currentError.has(threadId)) return
    currentError.delete(threadId)
    // persistLiveState already called by the backend.on chat.turn handler above
    // — no need to call it again here.
  })

  // ── JSONL polling for live tool calls ──────────────────────────────
  // The gateway WS doesn't stream tool_call/tool_result events.
  // Poll the JSONL file every 2s while the agent is working to pick up new tool calls.
  const pollTimers = new Map<string, ReturnType<typeof setInterval>>()
  const pollFilePositions = new Map<string, number>() // track file read position
  const pollSeenToolIds = new Map<string, Set<string>>()
  const sseClientCount = new Map<string, number>() // track active SSE clients per thread
  function startJsonlPoll(threadId: string, sessionKey: string): void {
    if (pollTimers.has(threadId)) return // already polling

    // Resolve the JSONL file path via the backend. Backends that don't expose
    // an on-disk session file skip live polling (they're expected to stream
    // tool calls through the chat.work event).
    const filePath = backend.getSessionFilePath?.(sessionKey) ?? null
    if (!filePath) return

    // Start from current file size (only read NEW entries)
    try {
      const stat = fs.statSync(filePath)
      pollFilePositions.set(threadId, stat.size)
    } catch {
      return
    }
    pollSeenToolIds.set(threadId, new Set())

    const timer = setInterval(() => {
      try {
        const stat = fs.statSync(filePath)
        const lastPos = pollFilePositions.get(threadId) ?? 0
        if (stat.size <= lastPos) return // no new data

        // Read only the new portion
        const fd = fs.openSync(filePath, 'r')
        const buf = Buffer.alloc(stat.size - lastPos)
        fs.readSync(fd, buf, 0, buf.length, lastPos)
        fs.closeSync(fd)
        pollFilePositions.set(threadId, stat.size)

        const newText = buf.toString('utf-8')
        const lines = newText.split('\n').filter(Boolean)
        const seen = pollSeenToolIds.get(threadId)!

        let latestThinking: { text: string; timestamp: number } | null = null
        for (const line of lines) {
          try {
            const entry = JSON.parse(line)
            if (entry.type !== 'message') continue
            const msg = entry.message
            if (!msg) continue
            const content = msg.content
            if (!Array.isArray(content)) continue

            for (const block of content) {
              // Extract thinking/reasoning text from assistant messages with tool calls
              // Only emit as thinking if this message also has tool calls
              if (block.type === 'text' && block.text && msg.role === 'assistant') {
                const hasToolCalls = content.some((b: any) => b.type === 'toolCall' || b.type === 'tool_use')
                if (hasToolCalls && block.text.trim()) {
                  // Track latest thinking per poll cycle - will emit after processing all lines
                  latestThinking = { text: block.text.trim(), timestamp: Date.now() }
                }
              }

              if (block.type === 'toolCall' || block.type === 'tool_use') {
                const id = block.id || ''
                if (id && seen.has(id)) continue
                seen.add(id)

                const input = block.arguments ?? block.input ?? {}
                const inputStr = typeof input === 'string' ? input : JSON.stringify(input)
                const work: WorkItem = {
                  type: 'tool_call',
                  name: block.name || 'tool',
                  input: inputStr,
                  toolCallId: id,
                  timestamp: Date.now()
                }
                // Emit to clients
                if (wsHandler) {
                  wsHandler.broadcastToChannel('chat', { type: 'chat.work', threadId, work })
                }
                chatEvents.emit('chat.work', { threadId, work })
                const items = currentWork.get(threadId) ?? []
                items.push(work)
                currentWork.set(threadId, items)
                // Forward to bus for repo-tracking
                bus.emit({
                  type: 'chat.work',
                  timestamp: new Date().toISOString(),
                  source: 'chat',
                  payload: { sessionKey, work }
                })
              }
            }

            // Also check for toolResult messages
            if (msg.role === 'toolResult') {
              const tcId = msg.toolCallId || ''
              const resultKey = `result:${tcId}`
              if (tcId && !seen.has(resultKey)) {
                seen.add(resultKey)
                const output = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
                const work: WorkItem = {
                  type: 'tool_result',
                  name: msg.name,
                  output,
                  toolCallId: tcId,
                  timestamp: Date.now()
                }
                if (wsHandler) {
                  wsHandler.broadcastToChannel('chat', { type: 'chat.work', threadId, work })
                }
                chatEvents.emit('chat.work', { threadId, work })
                const items = currentWork.get(threadId) ?? []
                items.push(work)
                currentWork.set(threadId, items)
              }
            }
          } catch {
            /* skip malformed lines */
          }
        }

        // Emit latest thinking from this poll cycle (single event, not per-message)
        if (latestThinking) {
          const work: WorkItem = {
            type: 'thinking',
            output: latestThinking.text,
            timestamp: latestThinking.timestamp
          }
          if (wsHandler) {
            wsHandler.broadcastToChannel('chat', { type: 'chat.work', threadId, work })
          }
          chatEvents.emit('chat.work', { threadId, work })
          const items = currentWork.get(threadId) ?? []
          items.push(work)
          currentWork.set(threadId, items)
        }
        // Persist whatever new work items arrived this cycle (R1) — debounced
        // through the live-state store so high-frequency poll bumps coalesce.
        persistLiveState(threadId)
      } catch {
        /* file read error — ignore */
      }
    }, 2000) // Poll every 2s — balanced between responsiveness and CPU load

    pollTimers.set(threadId, timer)
  }

  function stopJsonlPoll(threadId: string): void {
    const timer = pollTimers.get(threadId)
    if (timer) {
      clearInterval(timer)
      pollTimers.delete(threadId)
    }
    pollFilePositions.delete(threadId)
    pollSeenToolIds.delete(threadId)
  }

  // Subagent abstract events: when the backend reports its parent has
  // spawned a child subagent, the parent is conceptually idle (waiting for
  // the child). Translate that into a chat.status event for the parent's
  // thread so the UI clears its "working" indicator.
  backend.on('subagent.spawned', (data) => {
    const parentKey = data.parentKey as string | undefined
    const childKey = data.childKey as string | undefined
    const threadId = parentKey ? sessionToThread.get(parentKey as string) : undefined

    // Register the child session key so that events during execution
    // (chat.status, chat.work, chat.turn, etc.) get routed to any SSE
    // client that opens the subagent thread. Without this, the live state
    // cache is never populated and getHistory is the only source of truth
    // — which fails for LiteLLM subagents until the JSONL path bug is fixed.
    // For consistency, register even for native subagents; resolveSessionKey
    // would set the same mapping on first SSE connect anyway.
    if (childKey) {
      setMapping(childKey, childKey)
    }

    if (!threadId) return
    if (wsHandler) {
      wsHandler.broadcastToChannel('chat', { type: 'chat.status', threadId, status: 'idle' })
    }
    chatEvents.emit('chat.status', { threadId, status: 'idle' })
  })

  // Also proxy backend.status
  backend.on('backend.status', (data) => {
    if (wsHandler) {
      wsHandler.broadcastToChannel('chat', {
        type: 'backend.status',
        ...data
      })
    }
    chatEvents.emit('backend.status', data)
  })

  // deriveSessionKey is imported at module level from ./derive-session-key.js

  async function handleSend(
    threadIdOrLabel: string,
    text: string,
    attachments?: import('@sovereign/core').Attachment[],
    opts?: SendOptions
  ): Promise<void> {
    if (!threadIdOrLabel) return // No thread — don't send
    // Accept a bare UUID or a (legacy/bookmarked) label; route by canonical id.
    const threadId = threadManager.resolve(threadIdOrLabel)?.id ?? threadIdOrLabel

    // An ended ephemeral thread (a finished call) takes nothing more and starts no turn.
    const target = threadManager.get(threadId)
    if (target?.ephemeral && target.archived) throw new Error(`thread ${threadId} has ended`)

    // Context only: no queue, no dedup (a repeated line is a repeated line), no turn.
    if (opts?.contextOnly) {
      if (!backend.appendContext) throw new Error("this thread's backend cannot take context-only messages")
      if (!threadToSession.get(threadId)) setMapping(threadId, deriveSessionKey(threadId))
      await backend.appendContext(threadToSession.get(threadId)!, text)
      return
    }

    // The user's confirmed take-over moves the model first; any other send to a blocked thread is refused.
    if (opts?.takeOver) await modelLock?.takeOver(threadId)
    const block = opts?.takeOver === false ? modelLock?.blocked(threadId) : undefined
    if (block) throw new ModelLockedError(block)
    modelLock?.check(threadId)

    // Server-side rapid dedup (pre-queue) to prevent accidental duplicate inbound sends
    // (e.g. user double-clicks; client retries an HTTP that already succeeded).
    const last = recentUserSends.get(threadId)
    const now = Date.now()
    if (last && last.text === text && now - last.ts < USER_DEDUP_WINDOW_MS) {
      return
    }
    recentUserSends.set(threadId, { text, ts: now })

    // Ensure mapping exists up-front so the queue snapshot carries a valid
    // threadId even before the dispatcher gets to it.
    if (!threadToSession.get(threadId)) {
      setMapping(threadId, deriveSessionKey(threadId))
    }

    // Enqueue. The queue change listener will broadcast the new snapshot.
    // Then attempt to pump the queue — if the agent is idle this fires
    // immediately; if not, it'll fire when chat.status → 'idle' arrives.
    const queued = messageQueue.enqueue(threadId, text, {
      origin: opts?.origin,
      synthRole: opts?.synthRole,
      replaceKey: opts?.replaceKey
    })

    // Stash binary attachments in the transient sidecar keyed by the queue
    // item's id. pumpQueue retrieves them at dispatch time and passes them to
    // backend.sendMessage. Deduped sends (queued.deduplicated) never reach the
    // backend so we skip storing for them.
    if (attachments?.length && !queued.deduplicated) {
      attachmentSidecar.set(queued.id, attachments)
    }
    if (!queued.deduplicated) viaById.set(queued.id, viaOf(opts))
    // A new message is activity. A system notice (restart continuation, watcher
    // report) is not: what the agent then does with it is.
    if (!queued.deduplicated && opts?.synthRole !== 'system') touchThread(threadId)
    if (opts?.origin && !queued.deduplicated) {
      // Notify presence-aware consumers (last-origin tracker, etc.).
      bus.emit({
        type: 'chat.message.origin',
        timestamp: new Date().toISOString(),
        source: 'chat',
        payload: { threadId, origin: opts.origin, queueId: queued.id, text }
      })
    }

    // Immediate mode: bypass the queue gate and force-send right now. A send
    // the backend refuses stays in the queue as failed.
    if (opts?.immediate && !queued.deduplicated) {
      const sent = await forceSend(queued.id)
      if (sent) return
    }
    await pumpQueue(threadId)
  }

  async function handleAbort(threadId: string): Promise<void> {
    const sessionKey = threadToSession.get(threadId)
    if (sessionKey) {
      await backend.abort(sessionKey)
    }
    dropInFlight(threadId)
    // Stop means stop everything. Without this, aborting the running turn just
    // hands control to the next queued message, which starts immediately — the
    // user presses Stop and the agent carries straight on with the follow-up
    // they queued. Clear the rest of the thread's queue so a single Stop
    // actually halts the thread.
    //
    // (Claude Code's own wire protocol has an equivalent `cancel_queued` flag
    // on the interrupt control request, but `Query.interrupt()` in SDK 0.3.220
    // takes no arguments, so the SDK-side queue isn't reachable from here.
    // Sovereign's queue is the one that drives `pumpQueue`, so clearing it is
    // what actually stops the thread.)
    for (const item of messageQueue.getQueue(threadId)) {
      if (item.status === 'sending') continue // never tear out an in-flight send
      messageQueue.cancel(item.id)
    }
  }

  /** After an abort, the in-flight queue entry (if any) is moot — the agent
   *  won't produce a turn for it. Drop it so the user can re-send. */
  function dropInFlight(threadId: string): void {
    runCause.reset(threadId)
    const id = inFlightByThread.get(threadId)
    if (id) {
      inFlightByThread.delete(threadId)
      messageQueue.removeSent(id)
    }
  }

  // ── Model lock ────────────────────────────────────────────────────────────
  // A thread that loses its model stops as a user stop does, subagents included,
  // but keeps its queued messages: they start when it gets a model again.
  modelLock?.onTakeOver(async (threadId) => {
    const sessionKey = threadToSession.get(threadId) ?? deriveSessionKey(threadId)
    await backend.abort(sessionKey)
    dropInFlight(threadId)
    for (const child of await backend.listSubagents(sessionKey)) {
      if (child.status !== 'idle') await backend.stopSubagent?.(child.sessionKey)
    }
  })

  bus.on('model-lock.changed', () => {
    const payload = { locks: modelLock?.list() ?? [] }
    wsHandler?.broadcastToChannel('chat', { type: 'chat.model-locks', ...payload })
    chatEvents.emit('chat.model-locks', payload)
    // A thread that got its model back sends what it kept.
    for (const t of threadManager.list({ active: true })) void pumpQueue(t.id)
  })

  bus.on('model-lock.refused', (event) => {
    const { threadId, error } = event.payload as { threadId: string; error: string }
    // The refused send starts no turn: forget who was about to start it.
    injectedVia.delete(threadId)
    const errorData = { threadId, error, retryAfterMs: 0 }
    wsHandler?.broadcastToChannel('chat', { type: 'chat.error', ...errorData })
    chatEvents.emit('chat.error', errorData)
  })

  async function handleHistory(threadId: string, deviceId: string): Promise<void> {
    if (!threadId) return // No thread selected — nothing to fetch
    let sessionKey = threadToSession.get(threadId)
    if (!sessionKey) {
      sessionKey = deriveSessionKey(threadId)
      setMapping(threadId, sessionKey)
    }

    const startedAt = performance.now()
    // Always fetch fresh history from the backend
    let history: any[]
    let hasMore = false
    try {
      const result = await backend.getHistory(sessionKey)
      history = result.turns
      hasMore = result.hasMore
    } catch {
      history = []
    }

    if (wsHandler) {
      wsHandler.sendTo(deviceId, { type: 'chat.session.info', threadId, sessionKey, history, hasMore })

      // Send current backend connection status so the client indicator is accurate
      wsHandler.sendTo(deviceId, { type: 'backend.status', status: backend.status() })

      // Replay cached live state so reconnecting clients see in-progress work
      const status = currentStatus.get(threadId)
      let replayed: unknown[] = []
      if (status && status !== 'idle') {
        wsHandler.sendTo(deviceId, { type: 'chat.status', threadId, status })
        replayed = currentWork.get(threadId) ?? []
        for (const item of replayed) {
          wsHandler.sendTo(deviceId, { type: 'chat.work', threadId, work: item })
        }
        const text = currentStreamText.get(threadId)
        if (text) {
          wsHandler.sendTo(deviceId, { type: 'chat.stream', threadId, text, replay: true })
        }
      }
      console.log(
        `[ws-history] thread=${threadId} turns=${history.length} items=${replayed.length} ms=${(performance.now() - startedAt).toFixed(0)}`
      )
    }
  }

  async function handleFullHistory(threadId: string, deviceId: string): Promise<void> {
    if (!threadId) return
    let sessionKey = threadToSession.get(threadId)
    if (!sessionKey) {
      sessionKey = deriveSessionKey(threadId)
      setMapping(threadId, sessionKey)
    }

    try {
      // Full history via gateway RPC or direct file read — slower but complete
      const history = await backend.getFullHistory(sessionKey)
      // cache removed
      if (wsHandler) {
        wsHandler.sendTo(deviceId, { type: 'chat.session.info', threadId, sessionKey, history, hasMore: false })
      }
    } catch {
      // Silently fail — client already has partial history
    }
  }

  async function handleSessionCreate(label?: string): Promise<{ threadId: string; sessionKey: string }> {
    const thread = threadManager.create({ label: (label ?? '').trim() || 'untitled' })
    // sessionKey is now an identity wrapper around the UUID; kept in the
    // return shape for client-side back-compat during the cutover.
    const sessionKey = deriveSessionKey(thread.id)
    setMapping(thread.id, sessionKey)
    return { threadId: thread.id, sessionKey }
  }

  /** Force-send a queued/failed message immediately, bypassing the queue
   *  gate. Extracted as a local function so both `handleSend` (immediate
   *  mode) and the external `forceSend` method share the same path. */
  async function forceSend(id: string): Promise<boolean> {
    // Locate the queue item by scanning all thread queues.
    let found: QueuedMessage | undefined
    let foundThreadId: string | undefined
    for (const [tid, items] of messageQueue.getAllQueues()) {
      const item = items.find((m) => m.id === id)
      if (item) {
        found = item
        foundThreadId = tid
        break
      }
    }
    if (!found || !foundThreadId) return false
    // Never double-send an item already in flight.
    if (found.status === 'sending') return false

    const threadId = foundThreadId
    modelLock?.check(threadId)
    let sessionKey = threadToSession.get(threadId)
    if (!sessionKey) {
      sessionKey = deriveSessionKey(threadId)
      setMapping(threadId, sessionKey)
    }

    const attachments = attachmentSidecar.get(id)
    const via = viaById.get(id) ?? viaOf(found.origin ? { origin: found.origin } : undefined)
    viaById.delete(id)
    messageQueue.markSending(id)

    // Send directly to the backend — bypasses the inFlightByThread gate.
    // For Claude Code: pushes into the live InputPump (genuine mid-turn
    // injection). For local-llm: appends to the backend's internal
    // pendingQueue (processed as the next turn after the current one).
    const unsent = runCause.sent(threadId, isClientOrigin(found.origin))
    try {
      await backend.sendMessage(
        sessionKey,
        taggedText(threadId, found.text, found.origin),
        ...(attachments?.length ? [attachments] : ([] as []))
      )
    } catch (err) {
      unsent()
      refused(found, err)
      return false
    }
    delivered(found, via)
    // A turn that ended while this item headed the queue pumped nothing.
    if (!inFlightByThread.has(threadId)) void pumpQueue(threadId)

    return true
  }

  return {
    status: () => ({ name: 'chat', status: 'ok' }),
    handleSend,
    handleAbort,
    handleHistory,
    handleFullHistory,
    handleSessionCreate,
    getSessionKeyForThread: (tk: string) => threadToSession.get(tk),
    getThreadKeyForSession: (sk: string) => sessionToThread.get(sk),
    loadMapping,
    chatEvents,
    getLiveState: (threadId: string) => ({
      status: currentStatus.get(threadId),
      work: currentWork.get(threadId),
      streamText: currentStreamText.get(threadId),
      lastError: currentError.get(threadId)
    }),
    /** Ensure the JSONL poll is running for a thread — call when SSE connects */
    ensurePolling: (threadId: string, forceStatus?: string) => {
      const status = forceStatus ?? currentStatus.get(threadId)
      if (status && status !== 'idle' && !pollTimers.has(threadId) && (sseClientCount.get(threadId) ?? 0) > 0) {
        // Also update cached status so the SSE replay works
        if (forceStatus && !currentStatus.has(threadId)) {
          currentStatus.set(threadId, forceStatus)
        }
        const sessionKey = threadToSession.get(threadId) ?? deriveSessionKey(threadId)
        startJsonlPoll(threadId, sessionKey)
      }
    },
    /** Track SSE client connect/disconnect for a thread */
    trackSSEClient: (threadId: string) => {
      sseClientCount.set(threadId, (sseClientCount.get(threadId) ?? 0) + 1)
    },
    untrackSSEClient: (threadId: string) => {
      const count = (sseClientCount.get(threadId) ?? 1) - 1
      sseClientCount.set(threadId, Math.max(0, count))
      // Stop polling when no SSE clients are listening
      if (count <= 0) {
        stopJsonlPoll(threadId)
      }
    },
    resolveSessionKey: (threadIdOrLabel: string) => {
      // Accept a bare UUID or a (legacy/bookmarked) label; key by canonical id.
      const threadId = threadManager.resolve(threadIdOrLabel)?.id ?? threadIdOrLabel
      let sk = threadToSession.get(threadId)
      if (!sk) {
        sk = deriveSessionKey(threadId)
        setMapping(threadId, sk)
      }
      return sk
    },
    getQueueSnapshot: (threadId: string) => messageQueue.snapshot(threadId),
    cancelQueued: (id: string) => messageQueue.cancel(id),
    retryQueued: (id: string) => {
      const ok = messageQueue.markQueued(id)
      if (!ok) return false
      // Find the thread for this id by scanning snapshots (cheap; queues are small).
      for (const [tk, items] of messageQueue.getAllQueues()) {
        if (items.some((m) => m.id === id)) {
          void pumpQueue(tk)
          return true
        }
      }
      return true
    },
    forceSend,
    messageQueue,
    flushState: () => liveStateStore.flush(),

    /**
     * Inject an assistant turn produced outside the SDK (e.g. by
     * `presence_reply_text`). Runs the same lifecycle as a backend-sourced
     * `chat.turn`: WS broadcast, chatEvents emit, bus `chat.turn.completed`,
     * thread activity, and idle-status synthesis.
     *
     * The turn is NOT written into the SDK's JSONL (the session owns that
     * file); it lives only in the WS/SSE stream and the bus event log.
     * Clients that reconnect after the broadcast miss the turn — this
     * matches the semantics of a presence reply (transient notification,
     * not durable conversation history).
     */
    injectExternalTurn(threadId: string, content: string): void {
      const turn = {
        role: 'assistant' as const,
        content,
        timestamp: Date.now(),
        workItems: [] as unknown[],
        thinkingBlocks: [] as unknown[]
      }

      // Broadcast to connected WS clients.
      if (wsHandler) {
        wsHandler.broadcastToChannel('chat', { type: 'chat.turn', threadId, turn })
      }
      chatEvents.emit('chat.turn', { threadId, turn })

      // Emit the canonical bus event — triggers push notifications,
      // digest accumulation, and any other subscriber.
      bus.emit({
        type: 'chat.turn.completed',
        timestamp: new Date().toISOString(),
        source: 'chat',
        // No `userCaused`: no run on this thread, but a message an agent sent
        // here on purpose, so it is pushed, and not spoken under the override.
        payload: { threadId, turn }
      })

      touchThread(threadId, turn.timestamp)

      // Synthesize an idle status so the UI converges.
      const idleData = { threadId, status: 'idle' }
      if (wsHandler) {
        wsHandler.broadcastToChannel('chat', { type: 'chat.status', ...idleData })
      }
      chatEvents.emit('chat.status', idleData)
    }
  }
}
