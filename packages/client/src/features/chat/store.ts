import { createSignal, createEffect, untrack } from 'solid-js'
import { apiFetch } from '../../lib/api.js'
import type { Accessor } from 'solid-js'
import type { ParsedTurn, WorkItem, AgentStatus, QueuedMessage, MessageOrigin } from '@sovereign/core'
import type { WsStore } from '../../ws/ws-store.js'
import { renderMarkdown, stripThinkingBlocks } from '../../lib/markdown.js'
import { setBackendStatus, type ConnectionStatus } from '../connection/store.js'
import { mergeFetchedHistory } from './merge-history.js'
import { acknowledged, serverCopies, type OutgoingMessage } from './outgoing.js'
// Subpath import: pulling `absorbFoldableTurn` from the top-level
// `@sovereign/core` entry drags in bus/logger.js, which imports `node:fs` and
// breaks the browser bundle. The fold helper lives in its own file with zero
// node deps — import it directly.
import { absorbFoldableTurn } from '@sovereign/core/fold-system-events'
import { initQuestionsStore } from './questions-store.js'
import { withTakeOver } from '../threads/model-lock.js'
import { uploadFailure } from './upload-failure.js'
import { afterPaint, createThreadOpenTiming } from './load-timing.js'
import {
  showFaviconBadge,
  clearFaviconBadge,
  showFaviconSpinner,
  clearFaviconSpinner
} from '../../lib/favicon-badge.js'
import { getDeviceId } from '../../lib/device-id.js'
import { deviceName } from '../settings/device-name.js'

export const [turns, setTurns] = createSignal<ParsedTurn[]>([])
export const [agentStatus, setAgentStatus] = createSignal<AgentStatus>('idle')
export const [compacting, setCompacting] = createSignal(false)
export const [isRetryCountdownActive, setRetryActive] = createSignal(false)
export const [retryCountdownSeconds, setRetrySeconds] = createSignal(0)
export const [inputValue, _setInputValue] = createSignal('')
export const [hasMoreHistory, setHasMoreHistory] = createSignal(false)
export const [loadingMore, setLoadingMore] = createSignal(false)
/** Cursor for the next page of history — timestamp of the oldest loaded turn. */
const [oldestCursor, setOldestCursor] = createSignal<number | undefined>(undefined)
/** Track whether we've exhausted live history and should fetch from archives. */
const [liveHistoryExhausted, setLiveHistoryExhausted] = createSignal(false)

// Live streaming state — completely separate from turns[] (history)
export const [streamingText, setStreamingText] = createSignal('')
export const [streamingHtml, setStreamingHtml] = createSignal('')
export const [liveWork, setLiveWork] = createSignal<WorkItem[]>([])
export const [liveThinkingText, setLiveThinkingText] = createSignal('')

// Server-side outbound queue snapshot — populated by SSE `queue` events.
// Single source of truth for messages a user has sent that the agent has
// not yet finished processing. Render queue entries as pending bubbles
// in ChatView. There is no client-side pending queue — the app assumes
// always-online; if the server is unreachable the page wouldn't load at all.
export const [serverQueue, setServerQueue] = createSignal<QueuedMessage[]>([])

/** This client's sent messages that the server may not show yet: the open thread's, until the server holds a
 *  copy (`outgoing.ts`). They render as pending bubbles from the moment Enter is pressed. */
export const [outgoing, setOutgoing] = createSignal<OutgoingMessage[]>([])

/** Whether the open thread's history has loaded. 'loading' from a thread switch until its first history answer
 *  for that thread; 'failed' when every attempt failed. The chat view shows "Start a conversation" only once the
 *  history has loaded empty. */
export type HistoryState = 'idle' | 'loading' | 'loaded' | 'failed'
export const [historyState, setHistoryState] = createSignal<HistoryState>('idle')

/** Bumped on every connect and disconnect: a history answer that arrives after it changed belongs to a thread,
 *  or a connection, that is no longer open, and is dropped. */
let historyGeneration = 0

// Timestamps (ParsedTurn.timestamp) of assistant turns whose reply got
// spoken back through TTS. Populated from `voice.tts.audio` (kind:
// 'summary') pushes — MessageBubble reads this set to show a speaker icon
// instead of threading TTS delivery state through ParsedTurn itself.
export const [ttsDeliveredTurns, setTtsDeliveredTurns] = createSignal<Set<number>>(new Set())

/** Last send error — set on POST failure, cleared on next successful send or after 8 seconds. */
export const [sendError, setSendError] = createSignal<string | null>(null)

/** Persistent agent-side error — set from SSE `error` events, cleared when the
 *  agent successfully completes a new turn or the status returns to idle.
 *  Survives page reload (server replays it on SSE reconnect). */
export const [agentError, setAgentError] = createSignal<string | null>(null)

/** Prefill progress 0–1 while the LLM processes the prompt, null otherwise.
 *  Polled from /api/llm/slots while agentStatus is 'working'. */
export const [prefillProgress, setPrefillProgress] = createSignal<number | null>(null)

function draftKey(threadKey: string): string {
  return `sovereign:draft:${threadKey}`
}

// ── Debounced server draft save ──────────────────────────────────────
let draftSaveTimer: ReturnType<typeof setTimeout> | null = null

function debounceSaveDraftToServer(threadKey: string, text: string): void {
  if (draftSaveTimer) clearTimeout(draftSaveTimer)
  draftSaveTimer = setTimeout(() => {
    apiFetch('/api/chat/draft', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId: threadKey, text })
    }).catch(() => {
      /* ignore */
    })
  }, 300)
}

export function setInputValue(v: string): void {
  _setInputValue(v)
  if (currentThreadKey) {
    const tk = currentThreadKey()
    if (tk) {
      // Write-through to localStorage for instant local response
      try {
        localStorage.setItem(draftKey(tk), v)
      } catch {
        /* ignore */
      }
      // Debounce-save to server for cross-device sync
      debounceSaveDraftToServer(tk, v)
    }
  }
}

function loadDraft(threadKey: string): void {
  // Load from localStorage immediately for instant display
  try {
    const saved = localStorage.getItem(draftKey(threadKey))
    _setInputValue(saved ?? '')
  } catch {
    _setInputValue('')
  }
  // Then fetch from server and override if different
  apiFetch(`/api/chat/draft?thread=${encodeURIComponent(threadKey)}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data && typeof data.text === 'string') {
        // An answer that arrives after a thread switch must not fill the next thread's input.
        if ((currentThreadKey?.() ?? threadKey) === threadKey) _setInputValue(data.text)
        try {
          localStorage.setItem(draftKey(threadKey), data.text)
        } catch {
          /* */
        }
      }
    })
    .catch(() => {
      /* ignore, keep localStorage value */
    })
}

let retryTimer: ReturnType<typeof setInterval> | null = null
let ws: WsStore | null = null
let suppressLifecycleUntil = 0
let currentThreadKey: Accessor<string> | null = null

// Accumulated raw streaming text for the current in-progress turn
let streamingRawText = ''
// Offset into cleanStreamText after the last tool call — show only text after this point
let streamTextOffset = 0

// SSE connection
let eventSource: EventSource | null = null
// SSE sequence tracking for gap detection
let lastSSESeq = 0

// Content-hash dedup window for user-message SSE events
const recentUserMessages = new Map<string, number>() // content -> timestamp

export function startRetryCountdown(seconds: number): void {
  clearRetryCountdown()
  setRetrySeconds(Math.ceil(seconds))
  setRetryActive(true)
  retryTimer = setInterval(() => {
    const next = retryCountdownSeconds() - 1
    setRetrySeconds(next)
    if (next <= 0) clearRetryCountdown()
  }, 1000)
}

export function clearRetryCountdown(): void {
  if (retryTimer) {
    clearInterval(retryTimer)
    retryTimer = null
  }
  setRetryActive(false)
  setRetrySeconds(0)
}

// ── Helpers ──────────────────────────────────────────────────

/** Clear streaming text/html/thinking — everything except liveWork. */
function clearStreamingState(): void {
  streamingRawText = ''
  streamTextOffset = 0
  setStreamingText('')
  setStreamingHtml('')
  setLiveThinkingText('')
}

// ── LLM slot polling for prefill progress ────────────────────────────────────
// Polls /api/llm/slots every 500ms while the agent is working to compute what
// fraction of the prompt has been processed. Stops (and clears) on idle/turn.

let slotsPolltimer: ReturnType<typeof setInterval> | null = null
let slotsUnavailable = false

function startSlotsPolling(): void {
  if (slotsPolltimer || slotsUnavailable) return
  slotsPolltimer = setInterval(() => {
    apiFetch('/api/llm/slots')
      .then((r) => {
        if (r.status === 503) {
          slotsUnavailable = true
          stopSlotsPolling()
          return null
        }
        return r.ok ? r.json() : null
      })
      .then((slots) => {
        const slot = Array.isArray(slots) ? slots[0] : null
        // Only expose prefill data when the slot is actively processing.
        // state===1 and is_processing===true both mean "llama-server is running
        // inference right now". Without this guard the idle slot (is_processing:
        // false) would show a stale progress fraction while a cloud LLM handles
        // the request — data we do not have and must not display.
        const slotActive: boolean = slot?.is_processing === true || slot?.state === 1
        if (!slot || !slotActive) {
          setPrefillProgress(null)
          return
        }
        const total: number = slot.n_prompt_tokens ?? 0
        const processed: number = slot.n_prompt_tokens_processed ?? 0
        if (total > 0 && processed < total) {
          setPrefillProgress(processed / total)
        } else {
          setPrefillProgress(null)
        }
      })
      .catch(() => setPrefillProgress(null))
  }, 500)
}

function stopSlotsPolling(): void {
  if (slotsPolltimer) {
    clearInterval(slotsPolltimer)
    slotsPolltimer = null
  }
  setPrefillProgress(null)
}

/** Clear ALL live state including liveWork. Call only after liveWork
 *  has been merged into the completed turn (see the SSE `turn` handler). */
function clearLiveState(): void {
  clearStreamingState()
  setLiveWork([])
  stopSlotsPolling()
  setAgentError(null)
}

/** Clean text: strip thinking blocks and directive tags */
function cleanStreamText(raw: string): string {
  return stripThinkingBlocks(raw)
    .replace(/\[\[\s*(?:reply_to_current|reply_to:\s*[^\]]*|audio_as_voice)\s*\]\]/g, '')
    .trim()
}

// chat.ts prepends a one-word `[modality]\n` tag — or `[modality:deviceName]\n`
// when the sending connection announced a friendly device name — to
// outbound text on non-internal threads (see packages/chat/src/chat.ts
// pumpQueue) so the agent learns how a message arrived. The SDK persists
// exactly what it received, so a history reload reads the tag straight
// back out of the JSONL. Strip it here and normalize it into `origin` so
// MessageBubble can render an icon from one field regardless of source.
// Turns that already carry `origin` (the live SSE turn attaches it
// directly from the queue entry — see completeInFlight in chat.ts) pass
// through untouched, since their content never held the tag to begin with.
const ORIGIN_PREFIX_RE = /^\[(text|voice|ad4m|cron|webhook)(?::([^\]]+))?\]\n/

function stripOriginPrefix(turn: ParsedTurn): ParsedTurn {
  if (turn.role !== 'user' || turn.origin || !turn.content) return turn
  const match = ORIGIN_PREFIX_RE.exec(turn.content)
  if (!match) return turn
  const [, modality, deviceName] = match
  return {
    ...turn,
    content: turn.content.slice(match[0].length),
    origin: { modality, ...(deviceName ? { deviceName } : {}) }
  }
}

function stripOriginPrefixes(list: ParsedTurn[]): ParsedTurn[] {
  return list.map(stripOriginPrefix)
}

function getThinkingText(item: WorkItem | undefined): string {
  return (item?.output || item?.input || '').trim()
}

function shouldReplaceThinkingItem(previous: WorkItem | undefined, next: WorkItem): boolean {
  if (!previous || previous.type !== 'thinking' || next.type !== 'thinking') return false

  const previousText = getThinkingText(previous)
  const nextText = getThinkingText(next)
  if (!previousText || !nextText) return false

  return nextText.startsWith(previousText)
}

export function mergeLiveWorkItems(previousItems: WorkItem[], nextItem: WorkItem): WorkItem[] {
  if (nextItem.type !== 'thinking') {
    return [...previousItems, nextItem]
  }

  if (previousItems.length === 0) {
    return [nextItem]
  }

  const items = [...previousItems]
  const lastItem = items[items.length - 1]
  if (shouldReplaceThinkingItem(lastItem, nextItem)) {
    items[items.length - 1] = nextItem
    return items
  }

  items.push(nextItem)
  return items
}

// ─────────────────────────────────────────────────────────────

function resetState(): void {
  setTurns([])
  clearLiveState()
  setAgentStatus('idle')
  setCompacting(false)
  clearRetryCountdown()
  suppressLifecycleUntil = 0
  setHasMoreHistory(false)
  setLoadingMore(false)
  setOldestCursor(undefined)
  setLiveHistoryExhausted(false)
  recentUserMessages.clear()
  setServerQueue([])
  setOutgoing([])
  setHistoryState('idle')
  setTtsDeliveredTurns(new Set<number>())
  lastSSESeq = 0
  lastSentText = ''
  lastSentTime = 0
  if (import.meta?.env?.MODE === 'test') {
    chatInitialized = false
  }
}

// Client-side rapid double-submit dedup. Server has its own dedup as well;
// this just avoids burning round-trips when the user fat-fingers Enter.
let lastSentText = ''
let lastSentTime = 0

/** The origin of a message this client sends. The server speaks a reply under
 *  "Speak every reply" only when the run's message carries a device ID, so one
 *  sent before the socket has its ID falls back to this browser's own. */
export function clientOrigin(modality: 'text' | 'voice'): MessageOrigin {
  const connection = (globalThis as { __sovereignDeviceId?: string }).__sovereignDeviceId
  const name = deviceName()
  return { modality, deviceId: connection ?? getDeviceId(), ...(name ? { deviceName: name } : {}) }
}

/** Drop the outgoing messages the server now shows. */
function pruneOutgoing(): void {
  const list = outgoing()
  if (list.length === 0) return
  const key = currentThreadKey?.() ?? ''
  const kept = list.filter((o) => o.threadKey === key && !acknowledged(o, turns(), serverQueue()))
  if (kept.length !== list.length) setOutgoing(kept)
}

let outgoingSeq = 0
/** After the server took a message, how long its queue item or turn may still be on the way. */
const SETTLE_MS = 5000

/**
 * Send a chat message. POST to /api/chat/send → server enqueues into the
 * Sovereign queue → SSE broadcasts queue snapshots → the backend accepts it
 * and the server emits a chat.turn for the user message.
 *
 * No optimistic turn lives in `turns()`. The message shows at once as an
 * `outgoing` entry, a pending bubble, until the server queue or the turns hold
 * it (`outgoing.ts`); a failed POST drops it and shows the send error.
 */
export async function sendMessage(
  text: string,
  attachments?: File[],
  opts?: {
    threadId?: string
    /** Default: typed in this client. */
    origin?: MessageOrigin
    /** Bypass the queue gate — send directly to the backend. */
    immediate?: boolean
  }
): Promise<void> {
  const threadKey = opts?.threadId ?? currentThreadKey?.() ?? ''
  if (!threadKey) return // No thread selected — nothing to send to.

  const now = Date.now()
  if (text === lastSentText && now - lastSentTime < 2000 && !attachments?.length) {
    return
  }
  lastSentText = text
  lastSentTime = now

  // Show the message now. Only for the open thread: a send to another thread
  // (voice routing, `opts.threadId`) renders there when it is opened.
  const local: OutgoingMessage | null =
    text.trim() && threadKey === (currentThreadKey?.() ?? '')
      ? {
          id: `out-${++outgoingSeq}`,
          threadKey,
          text,
          sentAt: now,
          baseline: serverCopies(text, turns(), serverQueue())
        }
      : null
  if (local) setOutgoing((prev) => [...prev, local])
  const dropLocal = () => {
    if (local && outgoing().includes(local)) setOutgoing((prev) => prev.filter((o) => o !== local))
  }

  let body: Record<string, unknown> = {
    threadId: threadKey,
    message: text,
    origin: opts?.origin ?? clientOrigin('text')
  }
  if (opts?.immediate) body.immediate = true

  try {
    if (attachments?.length) {
      // Upload files to server, then send path references.
      const formData = new FormData()
      for (const f of attachments) formData.append('files', f)
      const uploadRes = await apiFetch('/api/uploads', { method: 'POST', body: formData })
      if (!uploadRes.ok) throw new Error(await uploadFailure(uploadRes))
      const { files: uploaded } = (await uploadRes.json()) as {
        files: { name: string; path: string; size: number; mediaType: string }[]
      }
      body = { ...body, attachments: uploaded.map((u) => ({ name: u.name, path: u.path, mediaType: u.mediaType })) }
    }
    const res = await withTakeOver((takeOver) =>
      apiFetch('/api/chat/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // `takeOver: false` too: it tells the server that this client asks, so no error goes into the thread.
        body: JSON.stringify({ ...body, takeOver })
      })
    )
    if (!res) {
      // The user kept the model where it is: the message goes back into the input.
      dropLocal()
      lastSentText = ''
      if (threadKey === (currentThreadKey?.() ?? '') && !inputValue()) setInputValue(text)
      return
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    // The SSE `queue` and `turn` events take over from the outgoing entry. A
    // send the server ignored as a duplicate gets neither, so the entry goes.
    if (local) setTimeout(dropLocal, SETTLE_MS)
    setSendError(null)
  } catch (err) {
    dropLocal()
    const msg = err instanceof Error ? err.message : 'Send failed'
    console.error('[chat] send failed:', err)
    setSendError(msg)
    // Auto-clear after 8 seconds so the banner doesn't persist forever.
    setTimeout(() => setSendError(null), 8000)
  }
}

/** Cancel a server-queued message (queued OR failed). */
export function cancelQueuedMessage(id: string): void {
  apiFetch(`/api/chat/queue/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {
    /* server will re-broadcast queue on retry; ignore transient errors */
  })
}

/** Re-queue a failed message for another send attempt. */
export function retryQueuedMessage(id: string): void {
  apiFetch(`/api/chat/queue/${encodeURIComponent(id)}/retry`, { method: 'POST' }).catch(() => {
    /* ignore */
  })
}

/** Force-send a queued message immediately — bypasses the queue gate.
 *  For Claude Code this injects mid-turn; for local-llm it queues as
 *  the next turn in the backend's internal pending queue. */
export function forceSendQueuedMessage(id: string): void {
  apiFetch(`/api/chat/queue/${encodeURIComponent(id)}/force-send`, { method: 'POST' }).catch(() => {
    /* ignore */
  })
}

/**
 * Unified infinite-scroll paginator — loads the next page of older history.
 * Seamlessly transitions from live JSONL history into pre-compaction archives
 * when live runs out.
 */
export function loadOlderPage(): void {
  const threadKey = currentThreadKey?.() ?? ''
  if (!threadKey || loadingMore() || !hasMoreHistory()) return
  setLoadingMore(true)

  const cursor = oldestCursor()
  const params = new URLSearchParams()
  if (cursor) params.set('before', String(cursor))
  params.set('limit', '50')

  // Decide which endpoint to hit — live history first, archives when exhausted
  const endpoint = liveHistoryExhausted()
    ? `/api/threads/${encodeURIComponent(threadKey)}/history/archived?${params}`
    : `/api/threads/${encodeURIComponent(threadKey)}/history?${params}`

  // A page that arrives after a thread switch belongs to the thread left.
  const generation = historyGeneration
  const stale = () => generation !== historyGeneration

  apiFetch(endpoint)
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (stale()) return
      if (!data) {
        setHasMoreHistory(false)
        return
      }

      const fetchedTurns: ParsedTurn[] = data.turns ?? []

      if (fetchedTurns.length > 0) {
        const older = stripOriginPrefixes(fetchedTurns)
        setTurns((prev) => {
          // Deduplicate by timestamp
          const existingTs = new Set(prev.map((t: ParsedTurn) => t.timestamp).filter(Boolean))
          const unique = older.filter((t: ParsedTurn) => !t.timestamp || !existingTs.has(t.timestamp))
          return [...unique, ...prev]
        })
        // Update cursor to the oldest turn in the new page
        if (data.oldestTimestamp) {
          setOldestCursor(data.oldestTimestamp)
        }
      }

      if (data.hasMore) {
        setHasMoreHistory(true)
      } else if (!liveHistoryExhausted()) {
        // Live history exhausted — check if archives exist by probing the
        // archived endpoint with the current cursor
        setLiveHistoryExhausted(true)
        const archiveParams = new URLSearchParams()
        if (data.oldestTimestamp) archiveParams.set('before', String(data.oldestTimestamp))
        archiveParams.set('limit', '1')
        apiFetch(`/api/threads/${encodeURIComponent(threadKey)}/history/archived?${archiveParams}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((archiveData) => {
            if (!stale()) setHasMoreHistory(archiveData?.turns?.length > 0 || archiveData?.hasMore)
          })
          .catch(() => {
            if (!stale()) setHasMoreHistory(false)
          })
      } else {
        // Archives also exhausted
        setHasMoreHistory(false)
      }
    })
    .catch(() => {
      /* ignore */
    })
    .finally(() => {
      if (!stale()) setLoadingMore(false)
    })
}

export function abortChat(): void {
  const threadKey = currentThreadKey?.() ?? ''
  if (threadKey) ws?.send({ type: 'chat.abort', threadKey } as any)
  clearLiveState()
  suppressLifecycleUntil = Date.now() + 2000
  setAgentStatus('cancelled' as AgentStatus)
  setTimeout(() => {
    setAgentStatus('idle')
  }, 1500)
}

// ── SSE connection management ────────────────────────────────

function connectSSE(threadKey: string): void {
  if (eventSource) {
    eventSource.close()
    eventSource = null
  }
  const generation = ++historyGeneration
  // A page of older messages in flight is now stale, and will not clear this.
  setLoadingMore(false)
  if (!threadKey) return
  /** This connection's answers apply only while it is the open one. */
  const current = () => generation === historyGeneration
  // Until the history answers, an empty list means "not loaded yet", not "no messages".
  if (turns().length === 0) setHistoryState('loading')

  const startTiming = (reason: 'open' | 'reconnect') =>
    createThreadOpenTiming(reason, (report) => {
      apiFetch(`/api/threads/${encodeURIComponent(threadKey)}/load-timing`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(report)
      }).catch(() => {})
    })
  let timing = startTiming('open')

  // Fetch history via HTTP GET immediately (fast, parallel with SSE)
  let historyLoaded = false
  let historyHasTurns = false
  let historyETag: string | null = null // §R.7 ETag for cache validation
  const fetchHistory = (attempt = 0) => {
    const headers: Record<string, string> = {}
    if (historyETag) headers['If-None-Match'] = historyETag
    const opening = timing
    opening.historyStarted()
    apiFetch(`/api/threads/${encodeURIComponent(threadKey)}/history`, { headers })
      .then((r) => {
        if (r.status === 304) return null // §R.7 Not modified — cache is valid
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const etag = r.headers.get('ETag')
        if (etag) historyETag = etag
        return r.text()
      })
      .then((body) => {
        if (!current()) return
        if (body === null) {
          // 304: the turns on screen are current, so they hold what a reconnect replayed.
          if (historyHasTurns && !historyLoaded) {
            historyLoaded = true
            setLiveWork([])
          }
          setHistoryState('loaded')
          return opening.historySettled()
        }
        opening.historyReceived(body.length)
        const data = JSON.parse(body)
        opening.historyParsed()
        setHistoryState('loaded')
        if (data.turns?.length) {
          // Merge instead of replacing: a just-sent user message that the
          // backend hasn't flushed to JSONL yet only lives in `turns()`. A
          // gap-triggered fetchHistory would otherwise wipe it. See
          // `merge-history.ts` for the rule.
          setTurns((prev) => mergeFetchedHistory(prev, stripOriginPrefixes(data.turns)))
          pruneOutgoing()
          setHasMoreHistory(data.hasMore ?? false)
          setLiveHistoryExhausted(false)
          // Set cursor from the oldest turn in the initial load
          if (data.oldestTimestamp) {
            setOldestCursor(data.oldestTimestamp)
          } else if (data.turns.length > 0) {
            setOldestCursor(data.turns[0].timestamp)
          }
          if (!historyLoaded) {
            historyLoaded = true
            historyHasTurns = true
            clearLiveState()
            // If live history has no more pages, probe archives to determine
            // whether hasMoreHistory should remain true
            if (!data.hasMore) {
              apiFetch(`/api/threads/${encodeURIComponent(threadKey)}/history/archived?limit=1`)
                .then((r) => (r.ok ? r.json() : null))
                .then((archiveData) => {
                  if (current() && archiveData?.turns?.length > 0) {
                    setHasMoreHistory(true)
                    setLiveHistoryExhausted(true)
                  }
                })
                .catch(() => {})
            }
          }
        }
        afterPaint(() => opening.historyRendered(turns().length))
      })
      .catch((err) => {
        if (!current()) return
        console.warn(`[chat] history fetch failed (attempt ${attempt + 1}):`, err)
        opening.historyFailed()
        // Retry up to 3 times with backoff (handles ERR_CONTENT_LENGTH_MISMATCH)
        if (attempt < 3) setTimeout(() => current() && fetchHistory(attempt + 1), 1000 * (attempt + 1))
        else {
          opening.historySettled()
          if (historyState() === 'loading') setHistoryState('failed')
        }
      })
  }
  fetchHistory()

  if (typeof EventSource === 'undefined') return
  const url = `/api/threads/${encodeURIComponent(threadKey)}/events`
  eventSource = new EventSource(url)
  lastSSESeq = 0

  // §R.3 SSE sequence gap detection. The server numbers every event of a
  // connection, so every listener below counts its event: one it skips reads as
  // a gap, and the reconcile can drop a message the transcript does not hold yet.
  function checkSeq(e: Event): boolean {
    const me = e as MessageEvent
    if (me.lastEventId) {
      const seq = parseInt(me.lastEventId, 10)
      if (!isNaN(seq)) {
        if (lastSSESeq > 0 && seq > lastSSESeq + 1) {
          // Gap detected — reconcile via fetchHistory but DO NOT drop the
          // current event. Dropping it caused just-sent user messages to
          // disappear: the synthesized `turn` event was discarded while the
          // backend hadn't yet flushed the input to JSONL, so the
          // reconcile-fetch returned a history without the user message
          // and `setTurns` wiped it. Letting the event through plus the
          // merge-aware fetch is belt-and-braces.
          console.warn(`[chat] SSE gap: expected ${lastSSESeq + 1}, got ${seq}. Reconciling...`)
          lastSSESeq = seq
          fetchHistory()
          return true
        }
        lastSSESeq = seq
      }
    }
    return true
  }

  // The server ends its live replay with this marker.
  eventSource.addEventListener('replay-end', (e) => {
    if (!checkSeq(e)) return
    const data = JSON.parse((e as MessageEvent).data)
    const replayed = timing
    afterPaint(() => replayed.replayRendered(data.items))
  })

  // EventSource reconnects on its own. The history may have failed to load
  // while the connection was down, and turns may have completed, so read it
  // again. The server replays the whole live state on every connection, so
  // drop the old copy first.
  let disconnected = false
  eventSource.addEventListener('open', () => {
    if (!disconnected) return
    disconnected = false
    // An open that never finished keeps its clock and its failure count.
    if (timing.reported()) timing = startTiming('reconnect')
    clearLiveState()
    historyLoaded = false
    if (historyState() === 'failed') setHistoryState('loading')
    fetchHistory()
  })

  // ── history: full history reload via SSE (server-pushed) ──
  eventSource.addEventListener('history', (e) => {
    const data = JSON.parse((e as MessageEvent).data)
    setTurns(stripOriginPrefixes(data.turns ?? []))
    setHasMoreHistory(data.hasMore ?? false)
    setLoadingMore(false)
    clearLiveState()
  })

  // ── status: agent status changes ──
  eventSource.addEventListener('status', (e) => {
    if (!checkSeq(e)) return
    const data = JSON.parse((e as MessageEvent).data)
    if (Date.now() < suppressLifecycleUntil && data.status !== 'idle') return
    setAgentStatus(data.status)
    if (data.status === 'working' || data.status === 'thinking') {
      startSlotsPolling()
      // Spin the favicon while the agent runs (visible in any tab).
      if (typeof document !== 'undefined') {
        void showFaviconSpinner()
      }
    } else {
      stopSlotsPolling()
      if (data.status === 'idle') {
        // Stop the spinner — the turn handler fires next and will show the
        // red badge when the tab is backgrounded.
        if (typeof document !== 'undefined') {
          clearFaviconSpinner()
        }
        // Clear streaming text/html/thinking but preserve liveWork —
        // the SSE `turn` event arrives AFTER `status: idle` (both
        // emitted synchronously from the same server callback, idle
        // first). The turn handler needs liveWork to populate the
        // completed turn's workItems before clearing it.
        clearStreamingState()
        // Clear the persistent error — agent went idle cleanly (not via a
        // turn completion, e.g. after stuck-status reset).
        setAgentError(null)
      }
    }
  })

  // ── stream: text streaming deltas ──
  eventSource.addEventListener('stream', (e) => {
    if (!checkSeq(e)) return
    const data = JSON.parse((e as MessageEvent).data)
    const isSubagent = threadKey.startsWith('subagent:')

    if (data.replay) {
      streamingRawText = data.text
    } else {
      streamingRawText += data.text
    }

    const cleaned = cleanStreamText(streamingRawText)
    const visible = cleaned.substring(streamTextOffset).trim()
    const isSentinel = /^(NO_REPLY|HEARTBEAT_OK|NO_?|HEART)/.test(visible) && visible.length < 15

    if (visible && !isSubagent && !isSentinel) {
      setStreamingText(visible)
      setStreamingHtml(renderMarkdown(visible))
    } else if (isSubagent && cleaned) {
      setAgentStatus('working')
    }
  })

  // ── work: tool calls, tool results, thinking blocks ──
  eventSource.addEventListener('work', (e) => {
    if (!checkSeq(e)) return
    const data = JSON.parse((e as MessageEvent).data)
    const work = data.work as WorkItem

    if (work.type === 'tool_call') {
      const cleaned = cleanStreamText(streamingRawText)
      streamTextOffset = cleaned.length
      setStreamingText('')
      setStreamingHtml('')
    }

    setLiveWork((prev) => mergeLiveWorkItems(prev, work))

    if (work.type === 'thinking') {
      setLiveThinkingText(work.output || work.input || '')
    }
  })

  // ── turn: completed turn ──
  // The server emits TWO chat.turn events per round trip on threads driven
  // by the Sovereign queue: a synthetic user turn (emitted from
  // [completeInFlight](../../../../../../packages/chat/src/chat.ts) when the
  // queued message is acknowledged) and the agent's reply. We dedup against
  // the last turn in case history already includes it.
  eventSource.addEventListener('turn', (e) => {
    if (!checkSeq(e)) return
    const data = JSON.parse((e as MessageEvent).data)
    const turn = stripOriginPrefix(data.turn as ParsedTurn)

    // Framing system turns (compaction chip, hook lifecycle output) are folded
    // into the preceding assistant turn's workItems as system_event rows so
    // they render inside the collapsible tool-call list rather than as a
    // standalone bubble between turns. If there's no preceding assistant turn
    // yet (rare — SessionStart hooks firing before the first reply), fall
    // through to the normal push so the info isn't dropped.
    const absorbed = absorbFoldableTurn(turn, turns())
    if (absorbed.absorbed) {
      setTurns(absorbed.turns)
      return
    }

    // Only the assistant's turn owns liveWork — never attach the agent's
    // tool calls / thinking to the synthetic user turn, or the UI will
    // render WorkSection above BOTH the user bubble and the assistant
    // bubble (same items shown twice). User turns always render with
    // empty workItems.
    const isUser = turn.role === 'user'
    const liveWorkItems = liveWork()
    const merged: ParsedTurn = {
      ...turn,
      workItems: isUser ? (turn.workItems ?? []) : turn.workItems?.length > 0 ? turn.workItems : liveWorkItems
    }

    setTurns((prev) => {
      const last = prev[prev.length - 1]
      if (last && last.role === merged.role && last.content === merged.content) {
        return [...prev.slice(0, -1), merged]
      }
      return [...prev, merged]
    })
    if (isUser) pruneOutgoing()
    if (!isUser) {
      clearLiveState()
      // Badge the favicon when an assistant turn completes while the tab
      // sits in the background. Each tab runs its own JS context + SSE
      // connection, so badge state scopes naturally to the active thread.
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        void showFaviconBadge()
      }
    }
  })

  // ── compacting ──
  eventSource.addEventListener('compacting', (e) => {
    checkSeq(e)
    const data = JSON.parse((e as MessageEvent).data)
    setCompacting(data.active)
  })

  // ── error ──
  // EventSource fires native 'error' on connection loss but auto-reconnects;
  // we don't show a banner for that (always-online assumption — the page
  // wouldn't be running if the server were genuinely gone). Custom error events
  // carry structured payloads: `error` sets the persistent agent-error banner
  // (survives reload via server-side SSE replay); `retryAfterMs` shows the
  // rate-limit countdown.
  eventSource.addEventListener('error', (e) => {
    checkSeq(e) // a connection loss carries no number
    const me = e as MessageEvent
    if (!me.data) {
      disconnected = true
      return
    }
    try {
      const data = JSON.parse(me.data)
      if (data.retryAfterMs) {
        startRetryCountdown(data.retryAfterMs / 1000)
      }
      if (data.error) {
        setAgentError(data.error as string)
      }
    } catch {
      /* native connection-loss error has no payload */
    }
  })

  // ── backend-status ──
  eventSource.addEventListener('backend-status', (e) => {
    checkSeq(e)
    const data = JSON.parse((e as MessageEvent).data)
    setBackendStatus(data.status as ConnectionStatus)
  })

  // ── queue: server-side outbound queue snapshot ──
  // Sent on SSE connect and again on every queue mutation. Drives the
  // visible "pending" / "sending" / "failed" bubbles in the UI.
  eventSource.addEventListener('queue', (e) => {
    checkSeq(e)
    const data = JSON.parse((e as MessageEvent).data)
    if (data.threadKey && data.threadKey !== threadKey) return
    const items: QueuedMessage[] = Array.isArray(data.items) ? data.items : []
    setServerQueue(items)
    pruneOutgoing()
  })

  // user-message SSE event removed — user turns are added optimistically in sendMessage()
  // and history fetches are the authoritative source of truth
}

function disconnectSSE(): void {
  historyGeneration++
  if (eventSource) {
    eventSource.close()
    eventSource = null
  }
}

/** Load the open thread's history again: the chat view's retry after every attempt failed. */
export function reloadHistory(): void {
  const key = currentThreadKey?.() ?? ''
  if (!key) return
  setHistoryState('loading')
  connectSSE(key)
}

let chatInitialized = false
/** The thread the chat store shows; `syncChatThread` follows the thread key to it. */
let prevThreadKey = ''
let questionsTeardown: (() => void) | null = null

/**
 * Follow a change of the open thread: drop the last thread's state, then load the new one's. The store's effect
 * calls it whenever the thread key changes; exported because effects never run under vitest.
 */
export function syncChatThread(): void {
  const key = currentThreadKey?.() ?? ''
  if (key === prevThreadKey) return
  prevThreadKey = key
  resetState()
  loadDraft(key)
  questionsTeardown?.()
  questionsTeardown = null
  if (key) {
    connectSSE(key)
    if (ws) questionsTeardown = initQuestionsStore(key, ws)
  } else {
    disconnectSSE()
  }
}

export function initChatStore(_threadKey: Accessor<string>, wsStore?: WsStore): (() => void) | void {
  ws = wsStore ?? null
  currentThreadKey = _threadKey
  if (!ws) return
  if (chatInitialized) return
  chatInitialized = true

  // Subscribe to WS for sending messages + features that still use WS
  ws.subscribe(['chat'])

  // Per-thread teardown for the questions store (`questionsTeardown`) is
  // refreshed on every thread switch so we drop stale WS handlers + pending
  // questions from the previous thread before subscribing to the new one.
  questionsTeardown = null
  prevThreadKey = _threadKey()
  if (_threadKey()) {
    connectSSE(_threadKey())
    loadDraft(_threadKey())
    if (ws) questionsTeardown = initQuestionsStore(_threadKey(), ws)
  }

  const unsubs: Array<() => void> = []

  createEffect(() => {
    _threadKey()
    // Only the key: the switch reads turns and history state it must not re-run on.
    untrack(syncChatThread)
  })

  clearLiveState()

  // chat.session.info from WS — response to chat.history.full requests for
  // older-message pagination. SSE handles the live event stream; this is
  // the only WS chat message the client still consumes.
  unsubs.push(
    ws.on('chat.session.info', (msg: any) => {
      const msgThread = msg.threadKey ?? msg.threadId
      if (msgThread && msgThread !== _threadKey()) return
      const history: ParsedTurn[] = stripOriginPrefixes(msg.history ?? [])
      setHasMoreHistory(msg.hasMore ?? false)
      setLoadingMore(false)
      setTurns(history)
      clearLiveState()
    })
  )

  // TTS delivery — marks the most recent assistant turn in the current
  // thread as spoken aloud, matched by threadId on the audio push. Ack
  // audio doesn't correspond to a finished turn, so only 'summary' counts.
  unsubs.push(
    ws.on('voice.tts.audio', (msg: any) => {
      if (msg.kind !== 'summary') return
      if (msg.threadId && msg.threadId !== _threadKey()) return
      const list = turns()
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].role === 'assistant') {
          setTtsDeliveredTurns((prev) => new Set(prev).add(list[i].timestamp))
          break
        }
      }
    })
  )

  // Thread event routing (still via WS)
  unsubs.push(
    ws.on('thread.event.routed' as any, (msg: any) => {
      const msgThread = msg.threadKey ?? msg.threadId
      if (msgThread && msgThread !== _threadKey()) return
      const entity = msg.entityBinding
      const evtType = msg.event?.type ?? 'unknown'
      const text = `[${msg.classification ?? 'NOTIFY'}] ${evtType} on ${entity?.entityType ?? ''}:${entity?.entityRef ?? ''}`
      setTurns((prev) => [
        ...prev,
        {
          role: 'system',
          content: text,
          timestamp: msg.event?.timestamp ?? new Date().toISOString()
        } as ParsedTurn
      ])
    })
  )

  // Visibility change — SSE auto-reconnects, but if we want fresh data on visibility:
  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      // Clear the "unread" badge — user is back on the tab.
      // Do NOT clear the spinner: it tracks agent-running state, not
      // tab-visibility state, and should stay until the agent goes idle.
      clearFaviconBadge()
      const key = _threadKey()
      // SSE auto-reconnects and sends fresh history, but if it's already connected
      // and we just want a refresh while idle, we can re-connect
      if (key && (!eventSource || eventSource.readyState === EventSource.CLOSED)) {
        connectSSE(key)
      }
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility)
    unsubs.push(() => document.removeEventListener('visibilitychange', onVisibility))
  }

  return () => {
    unsubs.forEach((u) => u())
    questionsTeardown?.()
    disconnectSSE()
    ws?.unsubscribe(['chat'])
    chatInitialized = false
  }
}

// Expose for testing
export { resetState as _resetState }
