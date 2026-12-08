const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function pad2(n: number): string {
  return n.toString().padStart(2, '0')
}

function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

// ── Timestamps ───────────────────────────────────────────────────────

/**
 * "Today at 14:05:22" for same-day timestamps, "Sat, Jun 15 at 14:05:22"
 * otherwise. `time: 'locale'` renders the clock via toLocaleTimeString
 * (MessageBubble's historic output).
 */
export function formatTimestamp(ts: number, opts: { time?: 'clock' | 'locale' } = {}): string {
  const d = new Date(ts)
  const now = new Date()
  const time =
    opts.time === 'locale'
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`

  if (isSameDay(d, now)) return `Today at ${time}`

  if (opts.time === 'locale') {
    return `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} at ${time}`
  }
  return `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${pad2(d.getDate())} at ${time}`
}

// ── Relative times ───────────────────────────────────────────────────

/**
 * Output shapes carried over from the call sites they replaced:
 *  - 'friendly' — "Just now" · "5m ago" · "3h ago" (same day only) · "Yesterday" · "Sat, Jun 15"
 *  - 'simple'   — "just now" · "5m ago" · "3h ago" (<24h) · locale date
 *  - 'rounded'  — "just now" · rounded "5m ago"/"3h ago" (<24h) · "Jun 15"
 *  - 'compact'  — "now" · "5m" · "3h" · "2d"
 */
export type RelativeTimeStyle = 'friendly' | 'simple' | 'rounded' | 'compact'

export function formatRelativeTime(ts: number, opts?: number | { now?: number; style?: RelativeTimeStyle }): string {
  const { now, style } =
    typeof opts === 'number'
      ? { now: opts, style: 'friendly' as const }
      : { now: opts?.now, style: opts?.style ?? 'friendly' }
  const diff = (now ?? Date.now()) - ts
  const seconds = Math.floor(diff / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)

  switch (style) {
    case 'compact': {
      if (diff < 60_000) return 'now'
      if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`
      if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`
      return `${Math.floor(diff / 86_400_000)}d`
    }
    case 'simple': {
      if (diff < 60_000) return 'just now'
      if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`
      if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`
      return new Date(ts).toLocaleDateString()
    }
    case 'rounded': {
      if (diff < 60_000) return 'just now'
      if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`
      if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`
      return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    }
  }

  if (seconds < 60) return 'Just now'
  if (minutes < 60) return `${minutes}m ago`

  const date = new Date(ts)
  const today = new Date(now ?? Date.now())
  const yesterday = new Date(now ?? Date.now())
  yesterday.setDate(today.getDate() - 1)

  if (isSameDay(date, today)) return `${hours}h ago`
  if (isSameDay(date, yesterday)) return 'Yesterday'

  return `${DAYS[date.getDay()]}, ${MONTHS[date.getMonth()]} ${date.getDate()}`
}

// ── Durations ────────────────────────────────────────────────────────

/**
 * Output shapes carried over from the call sites they replaced:
 *  - 'decimal'    — "320ms" · "1.5s" · "2.0m"
 *  - 'roundedMin' — "" for falsy · "320ms" · "1.5s" · "2m" (rounded)
 *  - 'hms'        — "3s" · "5m 3s" · "2h 5m"
 *  - 'ms'         — "320ms" · "3s" · "5m 3s"
 *  - 'hm'         — "5m" · "2h 5m" (whole minutes)
 *  - 'clock'      — "5:03"
 */
export type DurationStyle = 'decimal' | 'roundedMin' | 'hms' | 'ms' | 'hm' | 'clock'

export function formatDuration(ms: number, style: DurationStyle = 'decimal'): string {
  switch (style) {
    case 'decimal':
      if (ms < 1000) return `${ms}ms`
      if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
      return `${(ms / 60000).toFixed(1)}m`
    case 'roundedMin':
      if (!ms) return ''
      if (ms < 1000) return `${ms}ms`
      if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
      return `${Math.round(ms / 60_000)}m`
    case 'hms': {
      const s = Math.floor(ms / 1000)
      const h = Math.floor(s / 3600)
      const m = Math.floor((s % 3600) / 60)
      if (h > 0) return `${h}h ${m}m`
      if (m > 0) return `${m}m ${s % 60}s`
      return `${s}s`
    }
    case 'ms': {
      if (ms < 1000) return `${ms}ms`
      const seconds = Math.floor(ms / 1000)
      const minutes = Math.floor(seconds / 60)
      if (minutes > 0) return `${minutes}m ${seconds % 60}s`
      return `${seconds}s`
    }
    case 'hm': {
      const totalMin = Math.floor(ms / 60000)
      const h = Math.floor(totalMin / 60)
      const min = totalMin % 60
      if (h > 0) return `${h}h ${min}m`
      return `${min}m`
    }
    case 'clock': {
      const secs = Math.floor(ms / 1000)
      const mins = Math.floor(secs / 60)
      return `${mins}:${(secs % 60).toString().padStart(2, '0')}`
    }
  }
}

/**
 * Server uptime, in seconds. With `withDays` (default) 90061 → "1d 1h 1m";
 * without it hours accumulate past 24 (90000 → "25h 0m").
 */
export function formatUptime(seconds: number, opts: { withDays?: boolean } = {}): string {
  if (opts.withDays ?? true) {
    const d = Math.floor(seconds / 86400)
    const h = Math.floor((seconds % 86400) / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    if (d > 0) return `${d}d ${h}h ${m}m`
    if (h > 0) return `${h}h ${m}m`
    return `${m}m`
  }
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

// ── Byte / token counts ─────────────────────────────────────────────

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

export interface FormatBytesOptions {
  /** Smallest unit rendered — 'KB' forces e.g. 500 → "0.5 KB"→"1 KB". Default 'B'. */
  minUnit?: 'B' | 'KB'
  /** Largest unit rendered — bigger values stay in that unit (500 GB → "512000 MB"). Default 'GB'. */
  maxUnit?: 'MB' | 'GB' | 'TB'
  /** Decimals for units above minUnit. Default 1. The minUnit itself is always integral. */
  precision?: number
}

export function formatBytes(bytes: number | null | undefined, opts: FormatBytesOptions = {}): string {
  if (bytes == null || isNaN(bytes)) return '0 B'
  const minIdx = opts.minUnit === 'KB' ? 1 : 0
  const maxIdx = opts.maxUnit === 'TB' ? 4 : opts.maxUnit === 'MB' ? 2 : 3
  const precision = opts.precision ?? 1

  let idx = 0
  while (idx < BYTE_UNITS.length - 1 && bytes >= 1024 ** (idx + 1)) idx++
  idx = Math.min(Math.max(idx, minIdx), maxIdx)

  if (idx === 0) return `${bytes} B`
  const value = bytes / 1024 ** idx
  return `${value.toFixed(idx === minIdx ? 0 : precision)} ${BYTE_UNITS[idx]}`
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}
