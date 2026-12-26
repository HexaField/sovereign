import { describe, it, expect } from 'vitest'
import {
  formatTimestamp,
  formatRelativeTime,
  formatDuration,
  formatUptime,
  formatBytes,
  formatTokens
} from './format.js'

describe('formatBytes', () => {
  it('formats bytes under 1KB verbatim', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(null)).toBe('0 B')
    expect(formatBytes(undefined)).toBe('0 B')
  })

  it('scales through KB/MB/GB by default', () => {
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
    expect(formatBytes(3 * 1024 ** 3)).toBe('3.0 GB')
  })

  it('caps at maxUnit', () => {
    expect(formatBytes(3 * 1024 ** 3, { maxUnit: 'MB' })).toBe('3072.0 MB')
    expect(formatBytes(5 * 1024 ** 4, { maxUnit: 'GB' })).toBe('5120.0 GB')
    expect(formatBytes(5 * 1024 ** 4, { maxUnit: 'TB' })).toBe('5.0 TB')
  })

  it('honours precision', () => {
    expect(formatBytes(2048, { precision: 0 })).toBe('2 KB')
    expect(formatBytes(1536, { precision: 0 })).toBe('2 KB')
  })

  it('forces a floor unit with minUnit (integral)', () => {
    expect(formatBytes(500, { minUnit: 'KB' })).toBe('0 KB')
    expect(formatBytes(512 * 1024, { minUnit: 'KB' })).toBe('512 KB')
    expect(formatBytes(5 * 1024 * 1024, { minUnit: 'KB', maxUnit: 'TB' })).toBe('5.0 MB')
  })
})

describe('formatTokens', () => {
  it('formats small counts verbatim', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(999)).toBe('999')
  })

  it('abbreviates thousands and millions', () => {
    expect(formatTokens(1500)).toBe('1.5K')
    expect(formatTokens(2_500_000)).toBe('2.5M')
  })
})

describe('formatDuration', () => {
  it("'decimal' — ms, one-decimal s/m", () => {
    expect(formatDuration(320, 'decimal')).toBe('320ms')
    expect(formatDuration(1500, 'decimal')).toBe('1.5s')
    expect(formatDuration(120_000, 'decimal')).toBe('2.0m')
  })

  it("'roundedMin' — empty on falsy, whole minutes", () => {
    expect(formatDuration(0, 'roundedMin')).toBe('')
    expect(formatDuration(320, 'roundedMin')).toBe('320ms')
    expect(formatDuration(1500, 'roundedMin')).toBe('1.5s')
    expect(formatDuration(90_000, 'roundedMin')).toBe('2m')
  })

  it("'hms' — largest two units", () => {
    expect(formatDuration(3000, 'hms')).toBe('3s')
    expect(formatDuration(303_000, 'hms')).toBe('5m 3s')
    expect(formatDuration(7_500_000, 'hms')).toBe('2h 5m')
  })

  it("'ms' — whole seconds and minutes", () => {
    expect(formatDuration(320, 'ms')).toBe('320ms')
    expect(formatDuration(3000, 'ms')).toBe('3s')
    expect(formatDuration(303_000, 'ms')).toBe('5m 3s')
  })

  it("'hm' — whole minutes only", () => {
    expect(formatDuration(300_000, 'hm')).toBe('5m')
    expect(formatDuration(7_500_000, 'hm')).toBe('2h 5m')
  })

  it("'clock' — m:ss", () => {
    expect(formatDuration(5000, 'clock')).toBe('0:05')
    expect(formatDuration(303_000, 'clock')).toBe('5:03')
    expect(formatDuration(3_661_000, 'clock')).toBe('61:01')
  })

  it('defaults to decimal', () => {
    expect(formatDuration(1500)).toBe('1.5s')
  })
})

describe('formatUptime', () => {
  it('renders days by default', () => {
    expect(formatUptime(90061)).toBe('1d 1h 1m')
    expect(formatUptime(3660)).toBe('1h 1m')
    expect(formatUptime(120)).toBe('2m')
  })

  it('accumulates hours with withDays: false', () => {
    expect(formatUptime(90_000, { withDays: false })).toBe('25h 0m')
    expect(formatUptime(120, { withDays: false })).toBe('2m')
  })
})

describe('formatRelativeTime', () => {
  // A fixed afternoon in local time: "3h ago" stays on the same day, whatever the hour the test runs.
  const now = new Date(2026, 5, 15, 15, 0, 0).getTime()

  it("'friendly' (default) — Just now / Nm ago / Nh ago / Yesterday", () => {
    expect(formatRelativeTime(now - 30_000, now)).toBe('Just now')
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe('5m ago')
    expect(formatRelativeTime(now - 3 * 3_600_000, now)).toBe('3h ago')
    const yesterday = new Date(now)
    yesterday.setDate(yesterday.getDate() - 1)
    yesterday.setHours(12, 0, 0, 0)
    expect(formatRelativeTime(yesterday.getTime(), { now, style: 'friendly' })).toBe('Yesterday')
  })

  it("'simple' — lowercase, locale date past 24h", () => {
    expect(formatRelativeTime(now - 30_000, { now, style: 'simple' })).toBe('just now')
    expect(formatRelativeTime(now - 5 * 60_000, { now, style: 'simple' })).toBe('5m ago')
    expect(formatRelativeTime(now - 3 * 3_600_000, { now, style: 'simple' })).toBe('3h ago')
    expect(formatRelativeTime(now - 2 * 86_400_000, { now, style: 'simple' })).toBe(
      new Date(now - 2 * 86_400_000).toLocaleDateString()
    )
  })

  it("'rounded' — rounded units, short month past 24h", () => {
    expect(formatRelativeTime(now - 30_000, { now, style: 'rounded' })).toBe('just now')
    expect(formatRelativeTime(now - 90_000, { now, style: 'rounded' })).toBe('2m ago')
    expect(formatRelativeTime(now - 5_400_000, { now, style: 'rounded' })).toBe('2h ago')
    expect(formatRelativeTime(now - 2 * 86_400_000, { now, style: 'rounded' })).toBe(
      new Date(now - 2 * 86_400_000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    )
  })

  it("'compact' — now / Nm / Nh / Nd", () => {
    expect(formatRelativeTime(now - 30_000, { now, style: 'compact' })).toBe('now')
    expect(formatRelativeTime(now - 5 * 60_000, { now, style: 'compact' })).toBe('5m')
    expect(formatRelativeTime(now - 3 * 3_600_000, { now, style: 'compact' })).toBe('3h')
    expect(formatRelativeTime(now - 2 * 86_400_000, { now, style: 'compact' })).toBe('2d')
  })
})

describe('formatTimestamp', () => {
  it('prefixes same-day timestamps with "Today at"', () => {
    expect(formatTimestamp(Date.now())).toMatch(/^Today at \d{2}:\d{2}:\d{2}$/)
  })

  it('formats other days as "Day, Mon DD at HH:MM:SS"', () => {
    const ts = new Date(2001, 5, 15, 14, 5, 22).getTime()
    expect(formatTimestamp(ts)).toBe('Fri, Jun 15 at 14:05:22')
  })

  it("'locale' style renders a locale date for other days", () => {
    const d = new Date(2001, 5, 15, 14, 5, 22)
    const expected = `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} at ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
    expect(formatTimestamp(d.getTime(), { time: 'locale' })).toBe(expected)
  })
})
