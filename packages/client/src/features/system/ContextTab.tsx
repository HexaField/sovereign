// Context Tab — where model context goes. Tokens only; alerts live here,
// nowhere else. Polls /api/system/context every 60 s while open.

import { createSignal, onMount, onCleanup, For, Show, type Component } from 'solid-js'
import {
  formatRelativeTime as sharedFormatRelativeTime,
  formatTokens as sharedFormatTokens,
  formatDuration
} from '../../lib/format.js'
import { switchThread } from '../threads/store.js'
import { setActiveView } from '../nav/store.js'

// ── Types (mirror the endpoint) ───────────────────────────────────────

export interface HeadlineTileData {
  today: number | null
  weekAvg: number | null
  sparkline: (number | null)[]
}

export interface ContextReport {
  generatedAt: number
  window: { days: number; since: number; until: number }
  headline: {
    cacheReads: HeadlineTileData
    threadAvgPrompt: HeadlineTileData
    subagentAvgPrompt: HeadlineTileData
    callsToday: number
    shareOver400k: number | null
    coldRewritesToday: number
    coldRewriteTokensToday: number
  }
  cache: {
    files: number
    calls: number
    reads: number
    writes: number
    hitRate: number | null
    output: number
    coldRewrites: {
      idle: { calls: number; tokens: number }
      other: { calls: number; tokens: number }
      topSessions: { id: string; tokens: number }[]
    }
  }
  kinds: {
    kind: string
    sessions: number
    calls: number
    reads: number
    share: number | null
    avgPrompt: number | null
  }[]
  threadsNow: {
    threadId: string
    label?: string
    membraneId?: string
    sessionId?: string
    model?: string
    agentStatus?: string
    contextTokens: number | null
    contextWindow: number | null
    callsToday: number
    cacheReadsToday: number
    compactionsToday: number
    lastRecycle: { at: number; pre: number | null; post: number | null } | null
  }[]
  overTime: {
    sessionId: string
    kind: string
    label?: string
    points: { t: number; prompt: number }[]
    recycles: { t: number; freed: number }[]
    compactions: { t: number; preTokens: number }[]
  }[]
  tokensByKind: { kind: string; reads: number }[]
  tokensByMembrane: { membraneId: string | null; reads: number }[]
  topSessions: {
    id: string
    kind: string
    label?: string
    parent?: string
    calls: number
    reads: number
    maxPrompt: number
  }[]
  seenTools: { kind: string; tool: string; results: number; chars: number }[]
  toolCalls: { tool: string; calls: number }[]
  toolCallsTotal: number
  optimisations: {
    recycles: {
      count: number
      sessions: number
      tokensReclaimed: number
      medianPctFreed: number | null
      under5: number
      over30: number
      byDay: { start: number; count: number; freed: number }[]
      topSessions: { session: string; count: number }[]
    }
    cozempic: {
      passes: number
      medianSavedPct: number | null
      strategies: { name: string; charsSaved: number; messagesAffected: number }[]
    }
    toolFilter: { results: number; hits: number; trimmedChars: number; rawChars: number }
    stubs: { supersededChars: number; agedBulkChars: number; images: number; runs: number } | null
    coldRewrites: { idle: { calls: number; tokens: number }; other: { calls: number; tokens: number } }
  }
  subagentsByHarness: {
    harness: string
    runs: number
    completed: number
    failed: number
    running: number
    medianDurationMs: number | null
    cacheReadsToday: number
  }[]
  alerts: {
    kind: string
    severity: 'warning' | 'error'
    message: string
    count: number
    items: { label: string; sessionId?: string; threadId?: string }[]
  }[]
}

// ── Exported pure helpers (unit-tested) ───────────────────────────────

export const formatTokens = sharedFormatTokens

export function fmtPct(x: number | null | undefined): string {
  return x == null ? '–' : `${(x * 100).toFixed(1)}%`
}

export function fillPct(row: { contextTokens: number | null; contextWindow: number | null }): number {
  if (row.contextTokens == null || !row.contextWindow) return 0
  return Math.min(100, Math.round((row.contextTokens / row.contextWindow) * 100))
}

export function gaugeColor(pct: number): string {
  if (pct >= 80) return '#ef4444'
  if (pct > 60) return '#f59e0b'
  return '#22c55e'
}

export interface TileView {
  key: string
  label: string
  today: string
  vsAvg: string
  spark: number[]
}

/** The three headline tiles, each "today vs 7-day average" with a sparkline. */
export function headlineTiles(h: ContextReport['headline']): TileView[] {
  const vs = (t: HeadlineTileData) => (t.weekAvg == null ? '' : `7d avg ${sharedFormatTokens(t.weekAvg)}`)
  return [
    {
      key: 'reads',
      label: 'Tokens re-read today',
      today: sharedFormatTokens(h.cacheReads.today ?? 0),
      vsAvg: vs(h.cacheReads),
      spark: h.cacheReads.sparkline.map((v) => v ?? 0)
    },
    {
      key: 'thread-avg',
      label: 'Thread avg prompt',
      today: h.threadAvgPrompt.today == null ? '–' : sharedFormatTokens(h.threadAvgPrompt.today),
      vsAvg: vs(h.threadAvgPrompt),
      spark: h.threadAvgPrompt.sparkline.map((v) => v ?? 0)
    },
    {
      key: 'sub-avg',
      label: 'Subagent avg prompt',
      today: h.subagentAvgPrompt.today == null ? '–' : sharedFormatTokens(h.subagentAvgPrompt.today),
      vsAvg: vs(h.subagentAvgPrompt),
      spark: h.subagentAvgPrompt.sparkline.map((v) => v ?? 0)
    }
  ]
}

const KIND_COLORS: Record<string, string> = {
  thread: '#8b5cf6',
  subagent: '#10b981',
  harness: '#f59e0b',
  unknown: '#6b7280'
}
export const kindColor = (k: string): string => KIND_COLORS[k] ?? '#6b7280'

// ── Small components ──────────────────────────────────────────────────

const Sparkline: Component<{ values: number[]; color?: string; width?: number; height?: number }> = (props) => {
  const w = () => props.width ?? 72
  const h = () => props.height ?? 20
  const path = () => {
    const vs = props.values
    if (vs.length < 2 || vs.every((v) => v === 0)) return ''
    const max = Math.max(...vs, 1)
    const pts = vs.map((v, i) => `${(i / (vs.length - 1)) * w()},${h() - 2 - (v / max) * (h() - 4)}`)
    return `M ${pts.join(' L ')}`
  }
  return (
    <svg width={w()} height={h()} viewBox={`0 0 ${w()} ${h()}`}>
      <path d={path()} fill="none" stroke={props.color ?? 'var(--c-accent)'} stroke-width="1.5" opacity="0.85" />
    </svg>
  )
}

const Section: Component<{ title: string; children: any }> = (props) => (
  <div class="space-y-2">
    <h3 class="text-xs font-semibold tracking-wider uppercase" style={{ color: 'var(--c-text-muted)' }}>
      {props.title}
    </h3>
    {props.children}
  </div>
)

const ContextTab: Component = () => {
  const [report, setReport] = createSignal<ContextReport | null>(null)
  const [error, setError] = createSignal<string | null>(null)
  const [days, setDays] = createSignal<1 | 7>(1)
  const [reclaim, setReclaim] = createSignal<Record<string, { loading?: boolean; savedPct?: number; error?: string }>>(
    {}
  )

  async function load() {
    try {
      const res = await fetch(`/api/system/context?days=${days()}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setReport(await res.json())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load')
    }
  }

  async function runReclaimable(threadId: string, sessionId: string) {
    setReclaim((r) => ({ ...r, [threadId]: { loading: true } }))
    try {
      const res = await fetch('/api/system/context/reclaimable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: sessionId })
      })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
      setReclaim((r) => ({ ...r, [threadId]: { savedPct: body.savedPct } }))
    } catch (e) {
      setReclaim((r) => ({ ...r, [threadId]: { error: e instanceof Error ? e.message : 'failed' } }))
    }
  }

  let timer: ReturnType<typeof setInterval> | undefined
  onMount(() => {
    void load()
    timer = setInterval(load, 60_000)
    onCleanup(() => timer && clearInterval(timer))
  })

  const openThread = (id: string) => {
    switchThread(id)
    setActiveView('workspace')
  }

  const maxReads = () => Math.max(...(report()?.tokensByKind.map((k) => k.reads) ?? [1]), 1)
  const maxMemReads = () => Math.max(...(report()?.tokensByMembrane.map((m) => m.reads) ?? [1]), 1)
  const overTimeMax = () => Math.max(...(report()?.overTime.flatMap((s) => s.points.map((p) => p.prompt)) ?? [1]), 1)

  return (
    <div class="space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-bold" style={{ color: 'var(--c-text)' }}>
          Context
        </h2>
        <div class="flex items-center gap-1">
          <For each={[1, 7] as const}>
            {(d) => (
              <button
                class="cursor-pointer rounded-md px-2.5 py-1 text-[11px]"
                style={{
                  background: days() === d ? 'var(--c-accent)' : 'transparent',
                  color: days() === d ? '#fff' : 'var(--c-text)'
                }}
                onClick={() => {
                  setDays(d as 1 | 7)
                  void load()
                }}
              >
                {d === 1 ? '24h' : '7d'}
              </button>
            )}
          </For>
        </div>
      </div>

      <Show when={error()}>
        <div class="rounded border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400">{error()}</div>
      </Show>
      <Show when={!report() && !error()}>
        <div class="py-8 text-center text-sm opacity-50">Loading context report…</div>
      </Show>

      <Show when={report()}>
        {(r) => (
          <>
            {/* Alerts strip — one line per kind; click to name the offenders */}
            <Show when={r().alerts.length > 0}>
              <div class="space-y-1.5" data-section="alerts">
                <For each={r().alerts}>
                  {(a) => {
                    const [open, setOpen] = createSignal(false)
                    return (
                      <div
                        class="rounded-md border px-3 py-2 text-xs"
                        style={{
                          background: a.severity === 'error' ? 'rgba(239,68,68,0.08)' : 'rgba(245,158,11,0.08)',
                          'border-color': a.severity === 'error' ? 'rgba(239,68,68,0.35)' : 'rgba(245,158,11,0.35)',
                          color: a.severity === 'error' ? '#ef4444' : '#f59e0b'
                        }}
                      >
                        <div
                          class={a.items.length ? 'cursor-pointer' : ''}
                          onClick={() => a.items.length && setOpen(!open())}
                        >
                          {a.message}
                          <Show when={a.items.length > 0}>
                            <span class="opacity-60"> {open() ? '▾' : '▸'}</span>
                          </Show>
                        </div>
                        <Show when={open()}>
                          <div class="mt-1.5 space-y-0.5 border-t pt-1.5" style={{ 'border-color': 'inherit' }}>
                            <For each={a.items}>
                              {(item) => (
                                <div
                                  class={item.threadId ? "cursor-pointer hover:underline" : ''}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    if (item.threadId) openThread(item.threadId)
                                  }}
                                >
                                  {item.label}
                                </div>
                              )}
                            </For>
                            <Show when={a.count > a.items.length}>
                              <div class="opacity-60">…and {a.count - a.items.length} more</div>
                            </Show>
                          </div>
                        </Show>
                      </div>
                    )
                  }}
                </For>
              </div>
            </Show>

            {/* Headline tiles */}
            <div class="grid grid-cols-1 gap-3 md:grid-cols-3" data-section="headline">
              <For each={headlineTiles(r().headline)}>
                {(t) => (
                  <div
                    class="rounded-lg border p-3"
                    style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                  >
                    <div class="flex items-start justify-between gap-2">
                      <div>
                        <div class="text-xl font-bold" style={{ color: 'var(--c-text)' }}>
                          {t.today}
                        </div>
                        <div class="text-[10px] tracking-wider uppercase opacity-60">{t.label}</div>
                        <Show when={t.vsAvg}>
                          <div class="mt-0.5 text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                            {t.vsAvg}
                          </div>
                        </Show>
                      </div>
                      <Sparkline values={t.spark} />
                    </div>
                  </div>
                )}
              </For>
            </div>
            <div class="flex gap-3 text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
              <span>{r().headline.callsToday} calls today</span>
              <Show when={r().headline.shareOver400k != null}>
                <span>{fmtPct(r().headline.shareOver400k)} of prompt tokens in calls ≥ 400k</span>
              </Show>
              <Show when={r().headline.coldRewritesToday > 0}>
                <span>
                  {r().headline.coldRewritesToday} cold rewrites (
                  {sharedFormatTokens(r().headline.coldRewriteTokensToday)})
                </span>
              </Show>
            </div>

            {/* Threads now */}
            <Section title="Threads now">
              <div class="space-y-2" data-section="threads-now">
                <For each={r().threadsNow}>
                  {(t) => {
                    const pct = () => fillPct(t)
                    const rec = () => reclaim()[t.threadId]
                    return (
                      <div
                        class="cursor-pointer rounded-lg border p-3 transition-colors hover:ring-1 hover:ring-white/10"
                        style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                        onClick={() => openThread(t.threadId)}
                      >
                        <div class="flex items-center gap-2">
                          <span class="truncate text-sm font-medium" style={{ color: 'var(--c-text)' }}>
                            {t.label ?? t.threadId}
                          </span>
                          <Show when={t.membraneId}>
                            <span
                              class="rounded px-1.5 py-0.5 text-[10px]"
                              style={{ background: '#6b728022', color: '#6b7280' }}
                            >
                              {t.membraneId}
                            </span>
                          </Show>
                          <Show when={t.agentStatus && t.agentStatus !== 'idle'}>
                            <span
                              class="rounded px-1.5 py-0.5 text-[10px]"
                              style={{ background: '#3b82f622', color: '#3b82f6' }}
                            >
                              {t.agentStatus}
                            </span>
                          </Show>
                          <span class="ml-auto font-mono text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                            <Show when={t.contextTokens != null} fallback="no calls today">
                              {sharedFormatTokens(t.contextTokens!)} / {sharedFormatTokens(t.contextWindow ?? 0)} (
                              {pct()}%)
                            </Show>
                          </span>
                        </div>
                        <Show when={t.contextWindow}>
                          <div
                            class="mt-1.5 h-1 w-full overflow-hidden rounded-full"
                            style={{ background: 'var(--c-border)' }}
                          >
                            <div
                              class="h-full rounded-full"
                              style={{ width: `${pct()}%`, background: gaugeColor(pct()) }}
                            />
                          </div>
                        </Show>
                        <div
                          class="mt-1.5 flex flex-wrap items-center gap-3 text-[10px]"
                          style={{ color: 'var(--c-text-muted)' }}
                        >
                          <span>{t.callsToday} calls</span>
                          <span>{sharedFormatTokens(t.cacheReadsToday)} re-read</span>
                          <Show when={t.compactionsToday > 0}>
                            <span>{t.compactionsToday} compactions</span>
                          </Show>
                          <Show when={t.lastRecycle}>
                            {(rc) => (
                              <span>
                                last recycle {sharedFormatRelativeTime(rc().at, { style: 'simple' })}
                                <Show when={rc().pre != null}>
                                  {' '}
                                  ({sharedFormatTokens(rc().pre!)} → {sharedFormatTokens(rc().post!)})
                                </Show>
                              </span>
                            )}
                          </Show>
                          <span class="ml-auto" onClick={(e) => e.stopPropagation()}>
                            <Show when={t.sessionId}>
                              <Show
                                when={!rec()?.loading && rec()?.savedPct == null}
                                fallback={
                                  <span style={{ color: rec()?.error ? '#ef4444' : '#22c55e' }}>
                                    {rec()?.loading
                                      ? 'measuring…'
                                      : rec()?.error
                                        ? 'dry run failed'
                                        : `reclaimable ≈ ${rec()!.savedPct!.toFixed(0)}%`}
                                  </span>
                                }
                              >
                                <button
                                  class="cursor-pointer rounded border px-2 py-0.5 text-[10px]"
                                  style={{ 'border-color': 'var(--c-border)', color: 'var(--c-text-muted)' }}
                                  onClick={() => runReclaimable(t.threadId, t.sessionId!)}
                                  title="Cozempic dry run — how much a recycle would free"
                                >
                                  Reclaimable?
                                </button>
                              </Show>
                            </Show>
                          </span>
                        </div>
                      </div>
                    )
                  }}
                </For>
                <Show when={r().threadsNow.length === 0}>
                  <div class="py-4 text-center text-xs opacity-50">No threads</div>
                </Show>
              </div>
            </Section>

            {/* Context over time */}
            <Show when={r().overTime.some((s) => s.points.length > 1)}>
              <Section title="Context over time">
                <div
                  class="rounded-lg border p-3"
                  style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                  data-section="over-time"
                >
                  <svg class="w-full" viewBox="0 0 640 160" preserveAspectRatio="none" height="160">
                    <For each={r().overTime}>
                      {(s, si) => {
                        const color = () =>
                          kindColor(s.kind === 'unknown' ? 'unknown' : s.kind) ||
                          ['#8b5cf6', '#10b981', '#f59e0b', '#3b82f6', '#ec4899'][si() % 5]
                        const since = () => r().window.since
                        const until = () => r().window.until
                        const x = (t: number) => 8 + ((t - since()) / Math.max(until() - since(), 1)) * 624
                        const y = (p: number) => 150 - (p / overTimeMax()) * 138
                        const path = () =>
                          s.points.length > 1 ? `M ${s.points.map((p) => `${x(p.t)},${y(p.prompt)}`).join(' L ')}` : ''
                        return (
                          <>
                            <path d={path()} fill="none" stroke={color()} stroke-width="1.5" opacity="0.85" />
                            <For each={s.recycles}>
                              {(rc) => (
                                <path d={`M ${x(rc.t)} ${y(0) - 146} l 5 8 l -10 0 z`} fill={color()} opacity="0.9" />
                              )}
                            </For>
                            <For each={s.compactions}>
                              {(c) => <circle cx={x(c.t)} cy={y(c.preTokens)} r="3" fill={color()} opacity="0.7" />}
                            </For>
                          </>
                        )
                      }}
                    </For>
                  </svg>
                  <div class="mt-1 flex flex-wrap gap-3 text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                    <For each={r().overTime}>
                      {(s) => (
                        <span class="flex items-center gap-1">
                          <span class="inline-block h-2 w-2 rounded-full" style={{ background: kindColor(s.kind) }} />
                          {s.label ?? s.sessionId.slice(0, 8)}
                        </span>
                      )}
                    </For>
                    <span class="ml-auto opacity-60">▼ recycle · ● compaction</span>
                  </div>
                </div>
              </Section>
            </Show>

            {/* Where the tokens go */}
            <Section title="Where the tokens go">
              <div class="grid grid-cols-1 gap-3 md:grid-cols-2" data-section="tokens-go">
                <div
                  class="rounded-lg border p-3"
                  style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                >
                  <div class="mb-2 text-[10px] tracking-wider uppercase opacity-60">By kind</div>
                  <For each={r().tokensByKind}>
                    {(k) => (
                      <div class="mb-1.5 flex items-center gap-2 text-xs">
                        <span class="w-16" style={{ color: kindColor(k.kind) }}>
                          {k.kind}
                        </span>
                        <div class="h-2 flex-1 overflow-hidden rounded-full" style={{ background: 'var(--c-border)' }}>
                          <div
                            class="h-full rounded-full"
                            style={{ width: `${(k.reads / maxReads()) * 100}%`, background: kindColor(k.kind) }}
                          />
                        </div>
                        <span class="font-mono text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                          {sharedFormatTokens(k.reads)}
                        </span>
                      </div>
                    )}
                  </For>
                  <Show when={r().tokensByKind.length === 0}>
                    <div class="text-xs opacity-50">No calls in window</div>
                  </Show>
                </div>
                <div
                  class="rounded-lg border p-3"
                  style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                >
                  <div class="mb-2 text-[10px] tracking-wider uppercase opacity-60">By membrane</div>
                  <For each={r().tokensByMembrane}>
                    {(m) => (
                      <div class="mb-1.5 flex items-center gap-2 text-xs">
                        <span class="w-16 truncate" style={{ color: 'var(--c-text)' }}>
                          {m.membraneId ?? '—'}
                        </span>
                        <div class="h-2 flex-1 overflow-hidden rounded-full" style={{ background: 'var(--c-border)' }}>
                          <div
                            class="h-full rounded-full"
                            style={{ width: `${(m.reads / maxMemReads()) * 100}%`, background: 'var(--c-accent)' }}
                          />
                        </div>
                        <span class="font-mono text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                          {sharedFormatTokens(m.reads)}
                        </span>
                      </div>
                    )}
                  </For>
                  <Show when={r().tokensByMembrane.length === 0}>
                    <div class="text-xs opacity-50">No calls in window</div>
                  </Show>
                </div>
              </div>
              <div
                class="rounded-lg border p-3"
                style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
              >
                <div class="mb-2 text-[10px] tracking-wider uppercase opacity-60">Top sessions by cache reads</div>
                <For each={r().topSessions}>
                  {(s) => (
                    <div class="flex items-center gap-2 py-0.5 text-xs">
                      <span class="font-mono" style={{ color: 'var(--c-text-muted)' }}>
                        {s.id.slice(0, 8)}
                      </span>
                      <span
                        class="rounded px-1 text-[10px]"
                        style={{ background: `${kindColor(s.kind)}22`, color: kindColor(s.kind) }}
                      >
                        {s.kind}
                      </span>
                      <span class="truncate" style={{ color: 'var(--c-text)' }}>
                        {s.label ?? ''}
                      </span>
                      <Show when={s.parent}>
                        <span class="text-[10px] opacity-50">↳ {s.parent}</span>
                      </Show>
                      <span class="ml-auto font-mono text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                        {s.calls} calls · {sharedFormatTokens(s.reads)} · max {sharedFormatTokens(s.maxPrompt)}
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </Section>

            {/* Optimisations at work */}
            <Section title="Optimisations at work">
              <div class="grid grid-cols-1 gap-3 md:grid-cols-2" data-section="optimisations">
                <div
                  class="rounded-lg border p-3"
                  style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                >
                  <div class="mb-2 text-[10px] tracking-wider uppercase opacity-60">Recycles</div>
                  <div class="text-xs" style={{ color: 'var(--c-text)' }}>
                    {r().optimisations.recycles.count} in {r().optimisations.recycles.sessions} sessions ·{' '}
                    {sharedFormatTokens(r().optimisations.recycles.tokensReclaimed)} freed
                    <Show when={r().optimisations.recycles.medianPctFreed != null}>
                      {' '}
                      · median {r().optimisations.recycles.medianPctFreed!.toFixed(1)}%
                    </Show>
                  </div>
                  <div class="mt-1 text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                    {r().optimisations.recycles.under5} weak (&lt;5%) · {r().optimisations.recycles.over30} strong
                    (≥30%)
                  </div>
                  <div class="mt-2 flex items-end gap-1" style={{ height: '24px' }}>
                    <For each={r().optimisations.recycles.byDay}>
                      {(d) => (
                        <div
                          class="w-3 rounded-sm"
                          style={{
                            height: `${Math.min(100, (d.freed / Math.max(...r().optimisations.recycles.byDay.map((x) => x.freed), 1)) * 100)}%`,
                            'min-height': d.count ? '3px' : '0',
                            background: '#8b5cf6'
                          }}
                          title={`${d.count} recycles, ${sharedFormatTokens(d.freed)} freed`}
                        />
                      )}
                    </For>
                  </div>
                </div>
                <div
                  class="rounded-lg border p-3"
                  style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                >
                  <div class="mb-2 text-[10px] tracking-wider uppercase opacity-60">Cozempic strategies</div>
                  <Show
                    when={r().optimisations.cozempic.passes > 0}
                    fallback={<div class="text-xs opacity-50">No passes in window</div>}
                  >
                    <div class="mb-1 text-xs" style={{ color: 'var(--c-text)' }}>
                      {r().optimisations.cozempic.passes} passes · median{' '}
                      {r().optimisations.cozempic.medianSavedPct?.toFixed(1) ?? '–'}% saved
                    </div>
                    <For each={r().optimisations.cozempic.strategies.slice(0, 6)}>
                      {(s) => (
                        <div class="flex justify-between text-[11px]" style={{ color: 'var(--c-text-muted)' }}>
                          <span class="font-mono">{s.name}</span>
                          <span>
                            {sharedFormatTokens(s.charsSaved / 4)} · {s.messagesAffected} msgs
                          </span>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
                <div
                  class="rounded-lg border p-3"
                  style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                >
                  <div class="mb-2 text-[10px] tracking-wider uppercase opacity-60">Tool-output filter</div>
                  <div class="text-xs" style={{ color: 'var(--c-text)' }}>
                    {r().optimisations.toolFilter.hits} of {r().optimisations.toolFilter.results} results trimmed
                  </div>
                  <div class="text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                    {fmtPct(
                      r().optimisations.toolFilter.rawChars
                        ? r().optimisations.toolFilter.trimmedChars / r().optimisations.toolFilter.rawChars
                        : null
                    )}{' '}
                    of raw tool output cut
                  </div>
                </div>
                <div
                  class="rounded-lg border p-3"
                  style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                >
                  <div class="mb-2 text-[10px] tracking-wider uppercase opacity-60">Stubs & cold rewrites</div>
                  <Show when={r().optimisations.stubs}>
                    {(st) => (
                      <div class="text-xs" style={{ color: 'var(--c-text)' }}>
                        {sharedFormatTokens(st().supersededChars / 4)} superseded ·{' '}
                        {sharedFormatTokens(st().agedBulkChars / 4)} aged bulk
                        <Show when={st().images > 0}> · {st().images} images</Show>
                      </div>
                    )}
                  </Show>
                  <div class="mt-1 text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                    cold: {r().optimisations.coldRewrites.idle.calls} idle (
                    {sharedFormatTokens(r().optimisations.coldRewrites.idle.tokens)}) +{' '}
                    {r().optimisations.coldRewrites.other.calls} other (
                    {sharedFormatTokens(r().optimisations.coldRewrites.other.tokens)})
                  </div>
                </div>
              </div>
            </Section>

            {/* Subagents by harness */}
            <Section title="Subagents by harness">
              <div
                class="rounded-lg border p-3"
                style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
                data-section="harnesses"
              >
                <For each={r().subagentsByHarness}>
                  {(h) => (
                    <div class="flex items-center gap-3 py-1 text-xs">
                      <span class="w-20 font-medium" style={{ color: 'var(--c-text)' }}>
                        {h.harness}
                      </span>
                      <span style={{ color: 'var(--c-text-muted)' }}>{h.runs} runs</span>
                      <Show when={h.completed > 0}>
                        <span style={{ color: '#22c55e' }}>{h.completed} done</span>
                      </Show>
                      <Show when={h.failed > 0}>
                        <span style={{ color: '#ef4444' }}>{h.failed} failed</span>
                      </Show>
                      <Show when={h.running > 0}>
                        <span style={{ color: '#3b82f6' }}>{h.running} running</span>
                      </Show>
                      <Show when={h.medianDurationMs != null}>
                        <span style={{ color: 'var(--c-text-muted)' }}>
                          median {formatDuration(h.medianDurationMs!, 'hm')}
                        </span>
                      </Show>
                      <Show when={h.cacheReadsToday > 0}>
                        <span class="ml-auto font-mono text-[10px]" style={{ color: 'var(--c-text-muted)' }}>
                          {sharedFormatTokens(h.cacheReadsToday)} re-read today
                        </span>
                      </Show>
                    </div>
                  )}
                </For>
                <Show when={r().subagentsByHarness.length === 0}>
                  <div class="text-xs opacity-50">No subagent runs in window</div>
                </Show>
              </div>
            </Section>
          </>
        )}
      </Show>
    </div>
  )
}

export default ContextTab
