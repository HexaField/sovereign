// Client store for the simple conversation — the user↔Hex dialogue of the
// open thread, stripped of internal reasoning, tool calls, and subagent work.
//
// Data flows:
//   - REST: GET /api/threads/:id/simple-conversation while the simple view
//     shows (on toggle-on and on each thread switch). The server backfills a
//     thread's first view, and from then on summarises its replies with the
//     LLM — so the store fetches only when the view is actually in use.
//   - WS:   `chat.simple-conversation` events (live push, tagged by thread)
//
// The toggle signal `showSimpleView` controls whether the chat shows the
// full conversation or the simple view. The SummaryBubble icon drives this
// toggle. State persists to the `?simple` URL search param so a page
// refresh keeps the chosen mode.

import { createSignal } from 'solid-js'
import { apiFetch } from '../../lib/api.js'
import type { Accessor } from 'solid-js'
import type { WsStore } from '../../ws/ws-store.js'

export interface SimpleConversationEntry {
  role: 'user' | 'hex'
  text: string
  modality: string
  timestamp: string
}

// ── URL search param persistence ────────────────────────────────────

function readSimpleParam(): boolean {
  if (typeof location === 'undefined') return false
  const params = new URLSearchParams(location.search)
  return params.get('simple') === '1'
}

function writeSimpleParam(active: boolean): void {
  if (typeof history === 'undefined' || typeof location === 'undefined') return
  const url = new URL(location.href)
  if (active) url.searchParams.set('simple', '1')
  else url.searchParams.delete('simple')
  history.replaceState(null, '', url.toString())
}

// ── Signals ─────────────────────────────────────────────────────────

/** The entries held, with the thread they belong to and whether its fetch has answered. Tagging them by thread
 *  keeps the last thread's entries off screen after a switch, before the new thread's fetch answers. */
interface Held {
  thread: string
  entries: SimpleConversationEntry[]
  loaded: boolean
}
const NONE: Held = { thread: '', entries: [], loaded: false }
const [held, setHeld] = createSignal<Held>(NONE)
const [showSimpleView, setShowSimpleView] = createSignal(readSimpleParam())

/** The open thread's entries; none while another thread's are held. */
export function simpleConversationEntries(): SimpleConversationEntry[] {
  const h = held()
  return currentThread && h.thread === currentThread() ? h.entries : []
}

/** Whether the simple view shows and the open thread's entries have not loaded yet. */
export function simpleConversationLoading(): boolean {
  if (!showSimpleView() || !currentThread) return false
  const key = currentThread()
  const h = held()
  return !!key && !(h.thread === key && h.loaded)
}

export { showSimpleView }

export function toggleSimpleView(): void {
  setShowSimpleView((prev) => {
    const next = !prev
    writeSimpleParam(next)
    return next
  })
  if (showSimpleView() && currentThread) void fetchEntries(currentThread, currentThread())
}

/** The open thread, bound by initSimpleConversationStore. */
let currentThread: Accessor<string> | null = null

// ── Init / cleanup ──────────────────────────────────────────────────

export function initSimpleConversationStore(ws: WsStore, threadKey: Accessor<string>): () => void {
  currentThread = threadKey
  // Restore from URL on init (covers page refresh)
  setShowSimpleView(readSimpleParam())

  // Live push — new entries arrive one at a time, for any thread.
  const offEntry = ws.on('chat.simple-conversation', (msg: Record<string, unknown>) => {
    const entry = msg?.entry as SimpleConversationEntry | undefined
    const thread = threadKey()
    if (!entry?.text || msg?.threadId !== thread) return
    setHeld((h) =>
      h.thread === thread ? { ...h, entries: [...h.entries, entry] } : { thread, entries: [entry], loaded: false }
    )
  })

  // Fetch while the view shows: now, and whenever the open thread changes.
  // A plain poll, not an effect, so it runs under vitest; the entries are
  // tagged by thread, so the poll's delay never shows the last thread's.
  let lastKey = threadKey()
  if (showSimpleView()) void fetchEntries(threadKey, lastKey)
  const pollTimer = setInterval(() => {
    const key = threadKey()
    if (key !== lastKey) {
      lastKey = key
      if (showSimpleView()) void fetchEntries(threadKey, key)
    }
  }, 150)

  return () => {
    clearInterval(pollTimer)
    offEntry()
    currentThread = null
    setHeld(NONE)
    setShowSimpleView(false)
  }
}

async function fetchEntries(threadKey: Accessor<string>, key: string): Promise<void> {
  if (!key) return
  let fetched: SimpleConversationEntry[] = []
  try {
    const res = await apiFetch(`/api/threads/${encodeURIComponent(key)}/simple-conversation`)
    if (res.ok) {
      const data = (await res.json()) as { entries?: SimpleConversationEntry[] }
      fetched = data?.entries ?? []
    }
  } catch {
    // Best-effort — WS push backfills live. The view falls back to the full
    // conversation while it has no entries.
  }
  // Ignore a response for a thread the user has already left.
  if (threadKey() !== key) return
  const last = fetched[fetched.length - 1]?.timestamp ?? ''
  // Keep this thread's live entries that arrived after the snapshot was taken.
  setHeld((h) => ({
    thread: key,
    entries: [...fetched, ...(h.thread === key ? h.entries.filter((e) => e.timestamp > last) : [])],
    loaded: true
  }))
}
