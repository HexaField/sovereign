import { createSignal, createMemo, onMount, onCleanup, Show, For } from 'solid-js'
import { apiFetch } from '../../lib/api.js'
import { wsStore } from '../../ws/index.js'
import { threadKey, setThreadKey, reorderThreads } from '../threads/store.js'
import { closeDashboardModal } from '../nav/store.js'
import { createThreadActions } from '../threads/thread-actions.js'
import { PinMark, ThreadActionsButton, ThreadActionsMenu, ThreadRenameInput } from '../threads/ThreadActions.js'
import { SubagentsBadge, WorkingBadge, isWorking } from '../threads/ThreadStatus.js'
import { listedThreads } from '../threads/thread-order.js'
import { applyReorder, restoreOrder, snapshotOrder, type ReorderPlan } from '../threads/thread-drag.js'
import { createThreadDrag } from '../threads/thread-drag-controller.js'
import { DragGrip, DropLine } from '../threads/ThreadDrag.js'

/** The status dot's colour for a thread with unread agent replies. */
export const UNREAD_COLOR = '#3b82f6' // blue-500

export interface ThreadEntry {
  id: string
  label: string
  membraneId?: string
  agentStatus: string
  runningSubagents?: number
  lastActivity: number
  archived: boolean
  /** Agent replies that finished while no device had the thread focused. */
  unreadCount?: number
  /** The presence role (`gateway` or `internal`), when the thread holds one. */
  presence?: string
  /** Set while pinned to the top; `null` after an unpin broadcast. */
  pinnedAt?: number | null
  /** The thread's manual place (drag to reorder); `null` after a broadcast that drops it. */
  sortOrder?: number | null
}

interface MembraneMeta {
  id: string
  name: string
  color: string
  icon: string
}

interface PreviewData {
  lastMessage: string
  agentStatus: string
}

/** Age of `ts` at `now`, in the list's compact form: now, 5m, 3h, 2d. */
export function shortRelativeTime(ts: number, now: number): string {
  const diff = now - ts
  if (diff < 60_000) return 'now'
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m`
  if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h`
  return `${Math.floor(diff / 86400_000)}d`
}

/** The thread a `thread.updated` payload ({ threadId, patch } or { thread }) is about. */
const updatedThreadId = (payload: any): string | undefined => payload?.thread?.id ?? payload?.threadId ?? payload?.id

/** Apply a `thread.updated` payload to the list. The server's values replace the list's. */
export function applyThreadUpdate(list: ThreadEntry[], payload: any): ThreadEntry[] {
  const id = updatedThreadId(payload)
  if (!id) return list
  const patch = payload?.patch ?? payload?.thread ?? {}
  return list.map((t) => (t.id === id ? { ...t, ...patch } : t))
}

/** Drop a deleted thread from the list. */
export function removeThread(list: ThreadEntry[], id: string): ThreadEntry[] {
  return list.filter((t) => t.id !== id)
}

/** Apply a successful pin or unpin to the list. */
export function pinInList(list: ThreadEntry[], id: string, pinnedAt: number | undefined): ThreadEntry[] {
  return list.map((t) => (t.id === id ? { ...t, pinnedAt } : t))
}

/**
 * Reorder the list at once (a drop), then save it; puts the old order back if
 * the save fails. The shared store (header picker) is updated by `reorderThreads`.
 */
export async function reorderInList(
  get: () => ThreadEntry[],
  set: (list: ThreadEntry[]) => void,
  plan: ReorderPlan,
  save: (plan: ReorderPlan) => Promise<void> = reorderThreads
): Promise<void> {
  const snapshot = snapshotOrder(get(), plan.ids)
  set(applyReorder(get(), plan))
  try {
    await save(plan)
  } catch (err) {
    set(restoreOrder(get(), snapshot))
    throw err
  }
}

/** Apply a successful rename to the list. */
export function renameInList(list: ThreadEntry[], id: string, label: string): ThreadEntry[] {
  return list.map((t) => (t.id === id ? { ...t, label } : t))
}

// Re-render ages this often so "now" turns into "1m" without new data.
const CLOCK_MS = 30_000
// How many threads from the top of the list get a preview on load.
const PREVIEW_COUNT = 30
// Wait this long after an update before reading a thread's preview again: a burst
// of updates costs one read, and the transcript holds the new message by then.
const PREVIEW_DELAY_MS = 1_000

export default function ThreadList() {
  const [threads, setThreads] = createSignal<ThreadEntry[]>([])
  const [membranes, setMembranes] = createSignal<MembraneMeta[]>([])
  const [previews, setPreviews] = createSignal<Record<string, PreviewData>>({})
  const [search, setSearch] = createSignal('')
  const [loading, setLoading] = createSignal(true)
  const [now, setNow] = createSignal(Date.now())
  // Pin / Rename / Archive per thread (⋯ or right-click). The store's deleteThread
  // also moves the open thread elsewhere when it is the one archived.
  const actions = createThreadActions({
    // Read again after an archive: archiving a presence thread creates its replacement,
    // and `thread.created` is ignored while the confirmation is open.
    onDeleted: (id) => {
      setThreads((prev) => removeThread(prev, id))
      void loadThreads()
    },
    onRenamed: (id, label) => setThreads((prev) => renameInList(prev, id, label)),
    onPinned: (id, pinnedAt) => setThreads((prev) => pinInList(prev, id, pinnedAt))
  })

  // Drag to reorder (⠿ grip, or drag a row with the mouse).
  let listEl: HTMLDivElement | undefined
  const [reorderError, setReorderError] = createSignal('')
  const drag = createThreadDrag({
    items: () => filtered(),
    container: () => listEl,
    onReorder: (plan) => {
      setReorderError('')
      reorderInList(threads, setThreads, plan).catch((err: Error) => setReorderError(err.message || 'Reorder failed'))
    }
  })
  onCleanup(() => drag.dispose())

  const membraneMap = createMemo(() => {
    const m = new Map<string, MembraneMeta>()
    for (const mb of membranes()) m.set(mb.id, mb)
    return m
  })

  const filtered = createMemo(() => {
    const q = search().toLowerCase().trim()
    let list = listedThreads(threads())
    if (q) {
      list = list.filter((t) => {
        const mb = t.membraneId ? membraneMap().get(t.membraneId) : null
        return (
          t.label.toLowerCase().includes(q) ||
          (mb?.name ?? '').toLowerCase().includes(q) ||
          (previews()[t.id]?.lastMessage ?? '').toLowerCase().includes(q)
        )
      })
    }
    return list
  })

  async function loadThreads() {
    try {
      const [threadsRes, membranesRes] = await Promise.all([apiFetch('/api/threads'), apiFetch('/api/membranes')])
      if (threadsRes.ok) {
        const data = await threadsRes.json()
        setThreads(Array.isArray(data) ? data : (data.threads ?? []))
      }
      if (membranesRes.ok) {
        const data = await membranesRes.json()
        setMembranes(data.membranes ?? [])
      }
    } catch {
      /* ignore */
    } finally {
      setLoading(false)
    }
  }

  // The newest request per thread: an older read that answers late is dropped.
  const previewReads = new Map<string, number>()
  const previewTimers = new Map<string, ReturnType<typeof setTimeout>>()

  async function loadPreview(id: string) {
    const read = (previewReads.get(id) ?? 0) + 1
    previewReads.set(id, read)
    try {
      const res = await apiFetch(`/api/threads/${encodeURIComponent(id)}/preview`, {
        signal: AbortSignal.timeout(3000)
      })
      if (!res.ok) return
      const data = (await res.json()) as PreviewData
      if (previewReads.get(id) === read) setPreviews((prev) => ({ ...prev, [id]: data }))
    } catch {
      /* keep the preview already shown */
    }
  }

  function refreshPreviewSoon(id: string) {
    if (previewTimers.has(id)) return
    previewTimers.set(
      id,
      setTimeout(() => {
        previewTimers.delete(id)
        void loadPreview(id)
      }, PREVIEW_DELAY_MS)
    )
  }

  // New activity, or an agent that started or stopped, means a newer last message may exist.
  function onThreadUpdated(payload: any) {
    const id = updatedThreadId(payload)
    const find = () => threads().find((t) => t.id === id)
    const before = find()
    setThreads((prev) => applyThreadUpdate(prev, payload))
    const after = find()
    if (!id || !before || !after) return
    if (before.lastActivity !== after.lastActivity || before.agentStatus !== after.agentStatus) refreshPreviewSoon(id)
  }

  /** Read the list and its previews: on mount, and when updates may have been missed. */
  async function reload() {
    await loadThreads()
    const ids = listedThreads(threads())
      .slice(0, PREVIEW_COUNT)
      .map((t) => t.id)
    await Promise.all(ids.map(loadPreview))
  }

  onMount(() => {
    void reload()

    // The server sends `thread.updated` for new activity, live state (working,
    // running subagents) and renames; creations and deletions change membership.
    wsStore.subscribe(['threads'])
    // Updates missed while the tab slept (phone locked) or the socket was down (server restart).
    const catchUp = () => {
      if (!actions.busy()) void reload()
    }
    const offs = [
      wsStore.on('thread.updated', (msg: any) => onThreadUpdated(msg?.payload ?? msg)),
      wsStore.on('ws.reconnected', catchUp),
      // A full reload remounts every row, so hold it while a menu or rename field is open.
      wsStore.on('thread.created', () => {
        if (!actions.busy()) void loadThreads()
      }),
      wsStore.on('thread.deleted', (msg: any) => {
        const p = msg?.payload ?? msg
        const id = p?.threadId ?? p?.thread?.id ?? p?.id
        if (id) setThreads((prev) => removeThread(prev, id))
        else if (!actions.busy()) void loadThreads()
      })
    ]
    const clock = setInterval(() => setNow(Date.now()), CLOCK_MS)
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      setNow(Date.now())
      catchUp()
    }
    document.addEventListener('visibilitychange', onVisible)
    onCleanup(() => {
      for (const off of offs) off()
      wsStore.unsubscribe(['threads'])
      clearInterval(clock)
      for (const timer of previewTimers.values()) clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    })
  })

  function selectThread(id: string) {
    setThreadKey(id)
    window.location.hash = `#thread=${id}`
    closeDashboardModal()
  }

  return (
    <div class="flex h-full flex-col">
      <div class="shrink-0 px-3 pt-3 pb-2">
        <input
          type="text"
          placeholder="Search threads..."
          class="w-full rounded border px-2.5 py-1.5 text-xs outline-none"
          style={{
            background: 'var(--c-bg)',
            'border-color': 'var(--c-border)',
            color: 'var(--c-text)'
          }}
          value={search()}
          onInput={(e) => setSearch(e.currentTarget.value)}
        />
      </div>

      <Show when={reorderError()}>
        <div class="shrink-0 px-3 pb-1 text-xs" style={{ color: 'var(--c-danger, #e5484d)' }} role="alert">
          {reorderError()}
        </div>
      </Show>

      <div ref={(el) => (listEl = el)} class="flex-1 overflow-y-auto px-1">
        <Show when={!loading()} fallback={<div class="px-3 py-4 text-xs opacity-40">Loading...</div>}>
          <Show when={filtered().length > 0} fallback={<div class="px-3 py-4 text-xs opacity-40">No threads</div>}>
            <For each={filtered()}>
              {(thread, i) => {
                const mb = () => (thread.membraneId ? membraneMap().get(thread.membraneId) : null)
                const preview = () => previews()[thread.id]
                const working = isWorking(thread.agentStatus)
                const unread = (thread.unreadCount ?? 0) > 0
                const isCurrent = () => threadKey() === thread.id

                return (
                  <>
                    <div
                      role="button"
                      tabIndex={0}
                      data-thread-row={thread.id}
                      class="group relative flex w-full cursor-pointer items-start gap-1.5 rounded-md py-2 pr-1 pl-0.5 text-left transition-colors"
                      style={{
                        background: isCurrent() ? 'var(--c-hover-bg-strong)' : 'transparent',
                        color: 'var(--c-text)',
                        opacity: drag.draggingId() === thread.id ? 0.45 : undefined
                      }}
                      onPointerDown={(e) => drag.onRowPointerDown(e, thread.id)}
                      onMouseEnter={(e) => {
                        if (!isCurrent()) e.currentTarget.style.background = 'var(--c-hover-bg)'
                      }}
                      onMouseLeave={(e) => {
                        if (!isCurrent()) e.currentTarget.style.background = 'transparent'
                      }}
                      onClick={() => {
                        if (!actions.isRenaming(thread.id)) selectThread(thread.id)
                      }}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          selectThread(thread.id)
                        }
                      }}
                      onContextMenu={(e) => actions.onContextMenu(thread.id, e)}
                    >
                      <DropLine show={drag.lineAt(i())} pinned={drag.target()?.pinned} />
                      <Show when={i() === filtered().length - 1}>
                        <DropLine show={drag.lineAt(i() + 1)} pinned={drag.target()?.pinned} at="bottom" />
                      </Show>
                      <DragGrip drag={drag} threadId={thread.id} class="-my-2 w-4" />
                      {/* Working (green), else unread agent replies (blue), else idle (grey) */}
                      <span
                        data-thread-unread={!working && unread ? '' : undefined}
                        role={!working && unread ? 'img' : undefined}
                        aria-label={!working && unread ? 'Unread messages' : undefined}
                        title={!working && unread ? 'Unread messages' : undefined}
                        class="mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full"
                        style={{
                          background: working ? 'var(--c-success)' : unread ? UNREAD_COLOR : 'var(--c-text-muted)',
                          opacity: working || unread ? 1 : 0.3
                        }}
                      />

                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-1.5">
                          {/* Membrane badge */}
                          <Show when={mb()}>
                            {(m) => (
                              <span
                                class="inline-flex shrink-0 items-center rounded px-1 py-0.5 text-[9px] leading-none font-medium"
                                style={{ background: `${m().color}20`, color: m().color }}
                              >
                                {m().name}
                              </span>
                            )}
                          </Show>

                          <Show
                            when={actions.isRenaming(thread.id)}
                            fallback={
                              <>
                                <span class="truncate text-xs font-medium">
                                  {thread.label || thread.id.slice(0, 8)}
                                </span>
                                <PinMark thread={thread} />
                              </>
                            }
                          >
                            <ThreadRenameInput
                              initial={thread.label ?? ''}
                              onSave={(label) => actions.saveRename(thread.id, label)}
                              onDone={actions.stopRename}
                            />
                          </Show>

                          <span class="ml-auto shrink-0 text-[10px] opacity-40">
                            {thread.lastActivity ? shortRelativeTime(thread.lastActivity, now()) : ''}
                          </span>
                        </div>

                        <Show when={working || thread.runningSubagents || preview()?.lastMessage}>
                          <div class="mt-0.5 flex items-center gap-2">
                            <Show when={working}>
                              <WorkingBadge />
                            </Show>
                            <SubagentsBadge count={thread.runningSubagents} />
                            <Show when={preview()?.lastMessage}>
                              <p data-thread-preview class="min-w-0 truncate text-[11px] opacity-50">
                                {preview()!.lastMessage}
                              </p>
                            </Show>
                          </div>
                        </Show>
                      </div>

                      <ThreadActionsButton actions={actions} threadId={thread.id} />
                    </div>
                    <ThreadActionsMenu
                      actions={actions}
                      thread={thread}
                      class="mx-2.5 mb-1 overflow-hidden rounded-md text-xs"
                    />
                  </>
                )
              }}
            </For>
          </Show>
        </Show>
      </div>
    </div>
  )
}
