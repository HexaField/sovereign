// Thread settings: "GitHub items", the open PRs and issues this thread owns
// (one owner thread per item, @sovereign/tasks ownership.ts). Add takes an
// item (an owned one moves here, its old thread is told), Move hands it to
// another thread, Release leaves it unowned and ends its watches.
// Server: /api/threads/:id/items (packages/server/src/routes/thread-items.ts).

import { createEffect, createSignal, For, onCleanup, onMount, Show } from 'solid-js'
import { apiFetch } from '../../lib/api.js'
import { wsStore } from '../../ws/index.js'

export interface OwnedItem {
  taskId: string
  kind: 'pr' | 'issue'
  repo: string
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  checks?: 'pending' | 'passing' | 'failing' | 'unknown'
  review?: 'approved' | 'changes_requested' | 'review_required' | 'unknown'
  events: string[]
}

export interface ItemsApi {
  list(threadId: string): Promise<OwnedItem[]>
  /** Resolves to the thread's items; rejects with the server's reason. */
  add(threadId: string, item: string): Promise<OwnedItem[]>
  move(threadId: string, taskId: string, toThread: string): Promise<OwnedItem[]>
  release(threadId: string, taskId: string): Promise<OwnedItem[]>
}

/** Subscribe to the task events that can change a thread's items; returns the unsubscribe. */
export type TaskEvents = (onChange: () => void) => () => void

const TASK_EVENTS = ['task.updated', 'task.reassigned', 'task.state_changed', 'task.created']

async function items(res: Response): Promise<OwnedItem[]> {
  const body = (await res.json().catch(() => ({}))) as { items?: OwnedItem[]; error?: string }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body.items ?? []
}

const base = (threadId: string) => `/api/threads/${encodeURIComponent(threadId)}/items`
const post = (path: string, body?: unknown) =>
  apiFetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {})
  })

export const itemsApi: ItemsApi = {
  list: async (threadId) => items(await apiFetch(base(threadId))),
  add: async (threadId, item) => items(await post(base(threadId), { item })),
  move: async (threadId, taskId, to) =>
    items(await post(`${base(threadId)}/${encodeURIComponent(taskId)}/move`, { threadId: to })),
  release: async (threadId, taskId) => items(await post(`${base(threadId)}/${encodeURIComponent(taskId)}/release`))
}

export const wsTaskEvents: TaskEvents = (onChange) => {
  wsStore.subscribe(['tasks'])
  const offs = TASK_EVENTS.map((type) => wsStore.on(type, onChange))
  return () => {
    offs.forEach((off) => off())
    wsStore.unsubscribe(['tasks'])
  }
}

const CHECKS: Record<string, string> = { passing: 'CI passing', failing: 'CI failing', pending: 'CI running' }
const REVIEW: Record<string, string> = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  review_required: 'Review needed'
}
const STATE_COLOR: Record<OwnedItem['state'], string> = {
  open: 'var(--c-success, #3fb950)',
  draft: 'var(--c-text-muted)',
  merged: 'var(--c-accent, #a371f7)',
  closed: 'var(--c-danger, #f85149)'
}

/** The status line under an item: CI, review, the events its watches follow. */
export function itemStatus(item: OwnedItem): string {
  const parts: string[] = []
  if (item.checks && CHECKS[item.checks]) parts.push(CHECKS[item.checks])
  if (item.review && REVIEW[item.review]) parts.push(REVIEW[item.review])
  parts.push(item.events.length ? `Watching: ${item.events.join(', ')}` : 'Not watched')
  return parts.join(' · ')
}

export function GitHubItemsSection(props: {
  threadId: string
  threads: Array<{ id: string; label: string }>
  api?: ItemsApi
  events?: TaskEvents
}) {
  const api = () => props.api ?? itemsApi
  const [list, setList] = createSignal<OwnedItem[]>([])
  const [input, setInput] = createSignal('')
  const [error, setError] = createSignal('')
  const [busy, setBusy] = createSignal(false)

  async function load(): Promise<void> {
    const id = props.threadId
    if (!id) {
      setList([])
      return
    }
    try {
      const next = await api().list(id)
      if (id === props.threadId) setList(next)
    } catch (err) {
      if (id === props.threadId) setError((err as Error).message)
    }
  }

  async function run(action: () => Promise<OwnedItem[]>): Promise<boolean> {
    const id = props.threadId
    setBusy(true)
    setError('')
    try {
      const next = await action()
      if (id === props.threadId) setList(next)
      return true
    } catch (err) {
      setError((err as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function add(e: Event): Promise<void> {
    e.preventDefault()
    const item = input().trim()
    if (!item) return
    if (await run(() => api().add(props.threadId, item))) setInput('')
  }

  createEffect(() => {
    void props.threadId
    setError('')
    void load()
  })
  onMount(() => onCleanup((props.events ?? wsTaskEvents)(() => void load())))

  const others = () => props.threads.filter((t) => t.id !== props.threadId)

  // A row shows number, repository and state; its details open under it. Kept by task id,
  // so a reload (a task event) does not close an open row.
  const [expanded, setExpanded] = createSignal(new Set<string>())
  function toggle(taskId: string): void {
    const next = new Set(expanded())
    if (!next.delete(taskId)) next.add(taskId)
    setExpanded(next)
  }

  return (
    <div
      data-testid="github-items"
      style={{ 'margin-top': '10px', 'padding-top': '10px', 'border-top': '1px solid var(--c-border)' }}
    >
      <div class="text-xs font-medium" style={{ color: 'var(--c-text-heading)', 'margin-bottom': '6px' }}>
        GitHub items ({list().length})
      </div>
      <Show when={list().length === 0}>
        <div class="text-xs" style={{ color: 'var(--c-text-muted)', 'margin-bottom': '6px' }}>
          This thread owns no open PRs or issues.
        </div>
      </Show>
      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
        <For each={list()}>
          {(item) => {
            const open = () => expanded().has(item.taskId)
            return (
              <div
                data-testid="github-item"
                class="text-xs"
                style={{ display: 'flex', 'flex-direction': 'column', gap: '2px' }}
              >
                <button
                  type="button"
                  aria-expanded={open()}
                  title={`${item.repo}#${item.number} ${item.title}`}
                  onClick={() => toggle(item.taskId)}
                  style={{
                    display: 'flex',
                    'align-items': 'center',
                    gap: '6px',
                    'min-width': '0',
                    background: 'none',
                    border: 'none',
                    padding: '0',
                    cursor: 'pointer',
                    'text-align': 'left',
                    font: 'inherit'
                  }}
                >
                  <span style={{ color: 'var(--c-text-muted)', width: '10px', 'flex-shrink': '0' }}>
                    {open() ? '▾' : '▸'}
                  </span>
                  <span style={{ color: 'var(--c-text)', 'flex-shrink': '0' }}>#{item.number}</span>
                  <span
                    style={{
                      color: 'var(--c-text-muted)',
                      overflow: 'hidden',
                      'text-overflow': 'ellipsis',
                      'white-space': 'nowrap',
                      flex: '1',
                      'min-width': '0'
                    }}
                  >
                    {item.repo}
                  </span>
                  <span data-testid="item-state" style={{ color: STATE_COLOR[item.state], 'flex-shrink': '0' }}>
                    {item.state}
                  </span>
                </button>
                <Show when={open()}>
                  <div style={{ 'padding-left': '16px', display: 'flex', 'flex-direction': 'column', gap: '2px' }}>
                    <div style={{ color: 'var(--c-text)' }}>
                      {item.kind === 'pr' ? 'PR' : 'Issue'}: {item.title}
                    </div>
                    <div style={{ color: 'var(--c-text-muted)' }}>{itemStatus(item)}</div>
                    <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                      <a href={item.url} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--c-accent)' }}>
                        Open
                      </a>
                      <select
                        aria-label={`Move ${item.repo}#${item.number} to thread`}
                        disabled={busy() || others().length === 0}
                        value=""
                        onChange={(e) => {
                          const to = e.currentTarget.value
                          e.currentTarget.value = ''
                          if (to) void run(() => api().move(props.threadId, item.taskId, to))
                        }}
                        style={{
                          background: 'var(--c-bg)',
                          color: 'var(--c-text)',
                          border: '1px solid var(--c-border)',
                          'border-radius': '4px',
                          'font-size': '11px',
                          'max-width': '140px'
                        }}
                      >
                        <option value="">Move to thread…</option>
                        <For each={others()}>{(t) => <option value={t.id}>{t.label || t.id}</option>}</For>
                      </select>
                      <button
                        type="button"
                        disabled={busy()}
                        onClick={() => void run(() => api().release(props.threadId, item.taskId))}
                        title="Stop owning this item and end its watches"
                        style={{ color: 'var(--c-text-muted)', cursor: 'pointer', background: 'none', border: 'none' }}
                      >
                        Release
                      </button>
                    </div>
                  </div>
                </Show>
              </div>
            )
          }}
        </For>
      </div>
      <form onSubmit={(e) => void add(e)} style={{ display: 'flex', gap: '6px', 'margin-top': '6px' }}>
        <input
          aria-label="Add a GitHub item"
          placeholder="URL or owner/repo#123"
          value={input()}
          onInput={(e) => setInput(e.currentTarget.value)}
          disabled={busy()}
          style={{
            flex: '1',
            'min-width': '0',
            background: 'var(--c-bg)',
            color: 'var(--c-text)',
            border: '1px solid var(--c-border)',
            'border-radius': '4px',
            padding: '2px 6px',
            'font-size': '11px'
          }}
        />
        <button
          type="submit"
          disabled={busy() || !input().trim()}
          class="text-xs"
          style={{ color: 'var(--c-accent)', cursor: 'pointer', background: 'none', border: 'none' }}
        >
          Add
        </button>
      </form>
      <Show when={error()}>
        <div role="alert" class="text-xs" style={{ color: 'var(--c-danger, #f85149)', 'margin-top': '4px' }}>
          {error()}
        </div>
      </Show>
    </div>
  )
}
