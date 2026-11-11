import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { collectContext, createContextMetricsStore } from './collect.js'
import { buildReview } from './review.js'
import { buildReport } from './report.js'
import { renderReviewMarkdown } from './markdown.js'
import { createContextMetricsWorker } from './worker.js'

const HOUR = 3_600_000
const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

let root: string
let dataDir: string
let projectsDir: string
const UNTIL = Date.parse('2026-11-09T12:00:00Z')

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-metrics-'))
  dataDir = path.join(root, 'data')
  projectsDir = path.join(root, 'projects')
  fs.mkdirSync(path.join(dataDir, 'agent-backend', 'claude-code-state'), { recursive: true })
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true })
  fs.mkdirSync(projectsDir, { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

// ── Fixture writers ───────────────────────────────────────────────────

function writeTranscript(id: string, events: object[], proj = '-proj') {
  const dir = path.join(projectsDir, proj)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join('\n'))
}

function usage(t: number, u: { input?: number; read?: number; write?: number; output?: number }, msgId = 'm1') {
  return {
    timestamp: iso(t),
    message: {
      id: msgId,
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: u.input ?? 0,
        cache_read_input_tokens: u.read ?? 0,
        cache_creation_input_tokens: u.write ?? 0,
        output_tokens: u.output ?? 0
      }
    }
  }
}

function toolUse(t: number, id: string, name: string, command?: string, msgId = 't1') {
  return {
    timestamp: iso(t),
    message: {
      id: msgId,
      role: 'assistant',
      content: [{ type: 'tool_use', id, name, input: command ? { command } : {} }]
    }
  }
}

function toolResult(t: number, toolUseId: string, chars: number) {
  return {
    timestamp: iso(t),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'x'.repeat(chars) }] }
  }
}

function compactBoundary(t: number, preTokens: number) {
  return { timestamp: iso(t), subtype: 'compact_boundary', compactMetadata: { preTokens } }
}

function writeState(sessionKey: string, data: object) {
  const file = path.join(dataDir, 'agent-backend', 'claude-code-state', `${encodeURIComponent(sessionKey)}.json`)
  fs.writeFileSync(file, JSON.stringify({ version: 1, data }))
}

function writeLog(lines: string[]) {
  fs.writeFileSync(path.join(dataDir, 'logs', 'sovereign.stdout.log'), lines.join('\n'))
}

function writeThreads(threads: object[]) {
  fs.writeFileSync(path.join(dataDir, 'threads.json'), JSON.stringify({ version: 2, threads }))
}

function writeHarnessRun(key: string, record: object) {
  const dir = path.join(dataDir, 'agent-backend', 'harness', key)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(record))
}

const collect = () => collectContext({ dataDir, projectsDir })

// ── Transcript replay ─────────────────────────────────────────────────

describe('buildReview', () => {
  it('puts prompt tokens into the right bands per kind', () => {
    writeState('thread-1', { backendSessionId: 'sess-thread', label: 'Main' })
    writeState('sub-1', { backendSessionId: 'sess-sub', label: 'worker', parentSessionKey: 'thread-1' })
    writeTranscript('sess-thread', [
      usage(UNTIL - 1000, { read: 90_000, write: 5_000, input: 100 }, 'a1'),
      usage(UNTIL - 900, { read: 150_000, write: 0, input: 0 }, 'a2'),
      usage(UNTIL - 800, { read: 300_000, write: 0, input: 0 }, 'a3')
    ])
    writeTranscript('sess-sub', [usage(UNTIL - 700, { read: 450_000, write: 0, input: 0 }, 'b1')])

    const r = buildReview(collect(), { days: 1, until: UNTIL })
    const thread = r.byKind.get('thread')!
    const sub = r.byKind.get('subagent')!
    expect(thread.calls).toBe(3)
    expect(thread.bands).toEqual([95_100, 150_000, 300_000, 0])
    expect(sub.bands).toEqual([0, 0, 0, 450_000])
    expect(thread.sessions).toBe(1)
    expect(sub.sessions).toBe(1)
  })

  it('marks sessions with no state file unknown', () => {
    writeTranscript('sess-orphan', [usage(UNTIL - 500, { read: 10_000 }, 'o1')])
    const r = buildReview(collect(), { days: 1, until: UNTIL })
    expect(r.byKind.get('unknown')!.calls).toBe(1)
  })

  it('flags cold rewrites split by idle vs not', () => {
    writeTranscript('sess-cold', [
      // Previous call 2h before → cache TTL expired → idle cold rewrite.
      usage(UNTIL - 2 * HOUR - 1000, { read: 5_000, write: 1_000 }, 'c0'),
      usage(UNTIL - 1000, { read: 2_000, write: 80_000 }, 'c1'),
      // 5 min later → not idle.
      usage(UNTIL - 500, { read: 3_000, write: 70_000 }, 'c2'),
      // Warm call: reads 90% of prompt → not cold.
      usage(UNTIL - 400, { read: 90_000, write: 10_000 }, 'c3')
    ])
    const r = buildReview(collect(), { days: 1, until: UNTIL })
    expect(r.cold.idle).toEqual({ n: 1, tok: 80_000 })
    expect(r.cold.other).toEqual({ n: 1, tok: 70_000 })
    expect(r.coldBySession.get('sess-col')).toBe(150_000)
  })

  it('counts SDK compactions per kind with preTokens', () => {
    writeState('thread-1', { backendSessionId: 'sess-c', label: 'Main' })
    writeTranscript('sess-c', [
      usage(UNTIL - 2000, { read: 10_000 }, 'p0'),
      compactBoundary(UNTIL - 1500, 188_000),
      usage(UNTIL - 1000, { read: 20_000 }, 'p1')
    ])
    const r = buildReview(collect(), { days: 1, until: UNTIL })
    expect(r.byKind.get('thread')!.compactions).toEqual([188_000])
    expect(r.sessionStats[0].compactions).toEqual([{ t: UNTIL - 1500, preTokens: 188_000 }])
  })

  it('dedupes usage by message id and tool_use by block id', () => {
    writeTranscript('sess-dup', [
      usage(UNTIL - 1000, { read: 10_000 }, 'same'),
      usage(UNTIL - 999, { read: 10_000 }, 'same'),
      toolUse(UNTIL - 800, 'tu1', 'Bash', 'ls -la'),
      toolUse(UNTIL - 799, 'tu1', 'Bash', 'ls -la')
    ])
    const r = buildReview(collect(), { days: 1, until: UNTIL })
    expect(r.usage.calls).toBe(1)
    expect(r.toolCalls).toBe(1)
  })

  it('joins tool results to the tool_use the model made', () => {
    writeState('sub-1', { backendSessionId: 'sess-tr', parentSessionKey: 'p', label: 'w' })
    writeTranscript('sess-tr', [
      toolUse(UNTIL - 900, 'tu1', 'Bash', 'cd /repo && pnpm test'),
      toolResult(UNTIL - 800, 'tu1', 5000),
      toolResult(UNTIL - 700, 'unknown-id', 100)
    ])
    const r = buildReview(collect(), { days: 1, until: UNTIL })
    expect(r.seen.tools.get('subagent\tBash')).toEqual({ n: 1, chars: 5000 })
    expect(r.seen.tools.get('subagent\t?')).toEqual({ n: 1, chars: 100 })
    expect(r.seen.bash.get('pnpm test')).toEqual({ n: 1, chars: 5000 })
  })

  it('ignores transcript events before the window but keeps them for cold prev', () => {
    writeTranscript('sess-old', [
      usage(UNTIL - 2 * DAY, { read: 1_000, write: 60_000 }, 'old'),
      usage(UNTIL - 1000, { read: 5_000, write: 80_000 }, 'new')
    ])
    const r = buildReview(collect(), { days: 1, until: UNTIL })
    expect(r.usage.calls).toBe(1)
    // prev is 2 days old → idle cold rewrite.
    expect(r.cold.idle.n).toBe(1)
  })
})

// ── Log metrics ───────────────────────────────────────────────────────

describe('log metrics', () => {
  it('reads compactions, strategies (with table) and the tool filter, and skips retired recycle lines', () => {
    writeLog([
      `[metrics] auto-recycle session=abcd1234 model=m pre=100000 post=40000 reclaimed=60000 superseded=300 bulk=200 images=1 at=${iso(UNTIL - 3000)}`,
      `[metrics] auto-recycle session=abcd1234 model=m pre=100000 post=99000 reclaimed=1000 superseded=0 bulk=0 images=0 at=${iso(UNTIL - 2000)}`,
      `[metrics] context-strategy session=abcd1234 model=m saved=10795chars (47.9%) removed=3601 replaced=0 dur=12ms strategies=compact-summary-collapse:10716474:3583;tool-use-result-strip:79257:18 at=${iso(UNTIL - 1500)}`,
      `[metrics] tool session=abcd1234 model=m tool=Read in=100 out=9000 trimmed=3000 dur=5ms at=${iso(UNTIL - 1400)}`,
      `[metrics] subagent-tool session=sub12345 model=m tool=Edit in=80 out=4000 trimmed=0 dur=5ms harness=claude at=${iso(UNTIL - 1300)}`,
      `[metrics] tool session=old with no timestamp`,
      `[metrics] compaction session=abcd1234 model=m pre=90000 post=30000 reclaimed=60000 at=${iso(UNTIL - 9 * DAY)}`
    ])
    const collected = collect()
    // The session recycle is gone: its lines in older logs parse to nothing.
    expect(collected.metrics.map((m) => m.kind)).toEqual(['context-strategy', 'tool', 'subagent-tool', 'compaction'])
    expect(collected.metrics[3]).toMatchObject({ session: 'abcd1234', pre: 90_000, post: 30_000, reclaimed: 60_000 })
    const r = buildReview(collected, { days: 1, until: UNTIL })
    expect(r).not.toHaveProperty('recycles')
    expect(r).not.toHaveProperty('stubs')
    expect(r.strategies).toHaveLength(1)
    expect(r.strategies[0].savedPct).toBe(47.9)
    expect(r.strategies[0].strategies).toEqual([
      { name: 'compact-summary-collapse', charsSaved: 10_716_474, messagesAffected: 3583 },
      { name: 'tool-use-result-strip', charsSaved: 79_257, messagesAffected: 18 }
    ])
    expect(r.filter).toEqual({ results: 2, out: 13_000, trimmed: 3000, hit: 1 })
    expect(r.untimedMetrics).toBe(1)
  })
})

// ── Markdown ──────────────────────────────────────────────────────────

describe('renderReviewMarkdown', () => {
  it('prints the same tables the script printed', () => {
    writeState('thread-1', { backendSessionId: 'sess-md', label: 'Main' })
    writeTranscript('sess-md', [usage(UNTIL - 1000, { read: 42_000, write: 8_000, output: 500 }, 'm1')])
    writeLog([
      `[metrics] auto-recycle session=abcd1234 model=m pre=100000 post=40000 reclaimed=60000 at=${iso(UNTIL - 3000)}`,
      `[metrics] context-strategy session=abcd1234 model=m saved=500chars (25.0%) removed=1 replaced=0 dur=1ms at=${iso(UNTIL - 2000)}`
    ])
    const md = renderReviewMarkdown(buildReview(collect(), { days: 1, until: UNTIL }))
    expect(md).toContain('# Context review: 2026-11-08 to 2026-11-09')
    expect(md).toContain('| Cache reads | 42,000 tokens |')
    expect(md).toContain('| thread | 1 | 1 | 42,000 | 100.0% | 50,000 |')
    expect(md).toContain('| Local-LLM context-strategy passes, median saved | 1, 25.0% |')
    expect(md).not.toMatch(/recycl|cozempic/i)
  })
})

// ── Incremental collect ───────────────────────────────────────────────

describe('createContextMetricsStore', () => {
  it('reuses the parsed transcript when (path, size, mtime) is unchanged', () => {
    writeTranscript('sess-a', [usage(UNTIL - 1000, { read: 1000 }, 'a1')])
    const store = createContextMetricsStore({ dataDir, projectsDir })
    const first = store.collect().transcripts[0]
    const second = store.collect().transcripts[0]
    expect(second).toBe(first)
  })

  it('re-parses a transcript that grew and drops deleted ones', () => {
    writeTranscript('sess-a', [usage(UNTIL - 1000, { read: 1000 }, 'a1')])
    writeTranscript('sess-b', [usage(UNTIL - 1000, { read: 2000 }, 'b1')])
    const store = createContextMetricsStore({ dataDir, projectsDir })
    store.collect()
    const file = path.join(projectsDir, '-proj', 'sess-a.jsonl')
    fs.appendFileSync(file, '\n' + JSON.stringify(usage(UNTIL - 500, { read: 4000 }, 'a2')))
    const next = store.collect()
    const a = next.transcripts.find((t) => t.id === 'sess-a')!
    expect(a.events.filter((e) => e.kind === 'usage')).toHaveLength(2)
    expect(buildReview(next, { days: 1, until: UNTIL }).usage.read).toBe(7_000)
    fs.rmSync(path.join(projectsDir, '-proj', 'sess-b.jsonl'))
    expect(store.collect().transcripts).toHaveLength(1)
  })
})

// ── Report ────────────────────────────────────────────────────────────

describe('buildReport', () => {
  it('fills the Context-tab sections', () => {
    const threadId = 'aaaaaaaa-1111-4111-8111-111111111111'
    writeThreads([{ id: threadId, label: 'Chat', membraneId: 'mem', contextWindow: 200_000, agentStatus: 'idle' }])
    writeState(threadId, {
      backendSessionId: 'sess-t',
      label: 'Chat',
      contextWindow: 200_000,
      lastRecycleAt: UNTIL - 3500
    })
    // `lastRecycleAt` above is what a state file written before the recycle
    // was removed still holds; the report ignores it.
    writeState('sub-key', {
      backendSessionId: 'sess-s',
      label: 'worker',
      parentSessionKey: threadId,
      harness: 'claude',
      run: { startedAt: UNTIL - 2 * HOUR, done: true }
    })
    writeTranscript('sess-t', [
      usage(UNTIL - 2000, { read: 170_000, write: 10_000 }, 't1'),
      usage(UNTIL - 1000, { read: 185_000, write: 10_000 }, 't2')
    ])
    writeTranscript('sess-s', [usage(UNTIL - 1500, { read: 40_000 }, 's1')])
    writeLog([
      `[metrics] auto-recycle session=aaaaaaaa model=m pre=190000 post=80000 reclaimed=110000 at=${iso(UNTIL - 3500)}`,
      `[metrics] context-strategy session=aaaaaaaa model=m saved=5000chars (30.0%) removed=10 replaced=2 dur=9ms strategies=stale-reads:4000:8;image-stub:1000:2 at=${iso(UNTIL - 3400)}`
    ])
    writeHarnessRun('harness-1', {
      sessionKey: 'harness-1',
      parentKey: threadId,
      label: 'devin run',
      harness: 'devin',
      model: 'swe-2-high',
      status: 'completed',
      startedAt: UNTIL - 3 * HOUR,
      endedAt: UNTIL - 2 * HOUR
    })

    const r = buildReport(collect(), { days: 1, until: UNTIL })

    // Threads now: the thread row gauges against its window, at 97.5%.
    const row = r.threadsNow.find((t) => t.threadId === threadId)!
    expect(row.contextTokens).toBe(195_000)
    expect(row.contextWindow).toBe(200_000)
    expect(row.callsToday).toBe(2)
    expect(row.cacheReadsToday).toBe(355_000)
    expect(row).not.toHaveProperty('lastRecycle')

    // Headline.
    expect(r.headline.callsToday).toBe(3)
    expect(r.headline.cacheReads.today).toBe(395_000)
    expect(r.headline.threadAvgPrompt.today).toBe(187_500)
    expect(r.headline.subagentAvgPrompt.today).toBe(40_000)
    expect(r.headline.cacheReads.sparkline).toHaveLength(7)

    // Where tokens go.
    expect(r.tokensByKind.map((k) => [k.kind, k.reads])).toEqual([
      ['thread', 355_000],
      ['subagent', 40_000]
    ])
    expect(r.tokensByMembrane).toEqual([{ membraneId: 'mem', reads: 395_000 }])
    expect(r.topSessions[0].id).toBe('sess-t')

    // Optimisations.
    expect(Object.keys(r.optimisations)).toEqual(['strategies', 'toolFilter', 'coldRewrites'])
    expect(r.optimisations.strategies.runs).toBe(1)
    expect(r.optimisations.strategies.strategies[0].name).toBe('stale-reads')
    expect(r.overTime.every((s) => !('recycles' in s))).toBe(true)

    // Subagents by harness.
    const claude = r.subagentsByHarness.find((h) => h.harness === 'claude')!
    const devin = r.subagentsByHarness.find((h) => h.harness === 'devin')!
    expect(claude.runs).toBe(1)
    expect(claude.completed).toBe(1)
    expect(claude.cacheReadsToday).toBe(40_000)
    expect(devin.runs).toBe(1)
    expect(devin.medianDurationMs).toBe(HOUR)

    // Alerts: the thread is at 97.5% → one grouped hot-thread alert naming it.
    const hot = r.alerts.find((a) => a.kind === 'hot-thread')!
    expect(hot.count).toBe(1)
    expect(hot.items[0].threadId).toBe(threadId)
  })

  it('flags a hidden session only when its transcript ran in the window', () => {
    // Active parentless state file, not a thread → alert.
    writeState('ghost-key', { backendSessionId: 'sess-ghost', label: 'ghost' })
    writeTranscript('sess-ghost', [usage(UNTIL - 500, { read: 1000 }, 'g1')])
    // A stale parentless state file with no transcript at all → silent.
    writeState('stale-key', { backendSessionId: 'sess-stale', label: 'stale' })
    // A state file whose transcript's only calls predate the window → silent.
    writeState('old-key', { backendSessionId: 'sess-old', label: 'old' })
    writeTranscript('sess-old', [usage(UNTIL - 2 * DAY, { read: 1000 }, 'o1')])
    // An archived thread still counts as a thread → silent.
    writeThreads([{ id: 'arch-1', archived: true }])
    writeState('arch-1', { backendSessionId: 'sess-arch', label: 'arch' })
    writeTranscript('sess-arch', [usage(UNTIL - 500, { read: 1000 }, 'a1')])
    // A subagent (has a parent) is never hidden, even when it ran today.
    writeState('sub-key', { backendSessionId: 'sess-sub', parentSessionKey: 'ghost-key' })
    writeTranscript('sess-sub', [usage(UNTIL - 500, { read: 1000 }, 's1')])

    const r = buildReport(collect(), { days: 1, until: UNTIL })
    const hidden = r.alerts.filter((a) => a.kind === 'hidden-session')
    expect(hidden).toHaveLength(1)
    expect(hidden[0].count).toBe(1)
    expect(hidden[0].items).toEqual([{ label: 'ghost', sessionId: 'ghost-key' }])
  })

  it('groups thrashing subagents into one alert naming the worst five', () => {
    writeState('p', { backendSessionId: 'sess-p' })
    for (let i = 0; i < 6; i++) {
      writeState(`sub-${i}`, { backendSessionId: `sess-${i}`, parentSessionKey: 'p', label: `L${i}` })
      writeTranscript(`sess-${i}`, [
        ...Array.from({ length: 3 + i }, (_, j) => compactBoundary(UNTIL - 3000 + j, 100_000)),
        usage(UNTIL - 500, { read: 1000 }, `u${i}`)
      ])
    }
    // A retired auto-recycle line no longer raises an alert of its own.
    writeLog([
      `[metrics] auto-recycle session=sub-0 model=m pre=100000 post=99900 reclaimed=100 at=${iso(UNTIL - 1000)}`
    ])
    const r = buildReport(collect(), { days: 1, until: UNTIL })
    expect(r.alerts.map((a) => a.kind)).toEqual(['thrashing-subagent'])
    const thrash = r.alerts[0]
    expect(thrash.message).toBe('6 subagents compacted 3+ times today')
    expect(thrash.count).toBe(6)
    // The worst five, most compactions first.
    expect(thrash.items).toHaveLength(5)
    expect(thrash.items[0].label).toBe('L5 compacted 8 times')
    expect(thrash.items[0].sessionId).toBe('sess-5')
  })

  it('flags a thrashing subagent and cold-write dominance', () => {
    writeState('p', { backendSessionId: 'sess-p' })
    writeState('sub', { backendSessionId: 'sess-th', parentSessionKey: 'p', label: 'thrasher' })
    writeTranscript('sess-th', [
      compactBoundary(UNTIL - 3000, 100_000),
      compactBoundary(UNTIL - 2500, 90_000),
      compactBoundary(UNTIL - 2000, 80_000),
      usage(UNTIL - 1500, { write: 60_000, read: 0 }, 'x1'),
      usage(UNTIL - 1000, { write: 60_000, read: 0 }, 'x2'),
      usage(UNTIL - 500, { write: 60_000, read: 0 }, 'x3')
    ])
    const r = buildReport(collect(), { days: 1, until: UNTIL })
    expect(r.alerts.some((a) => a.kind === 'thrashing-subagent')).toBe(true)
    expect(r.alerts.some((a) => a.kind === 'cold-writes')).toBe(true)
  })

  it('fills all seven headline buckets over a rolling week, whatever `days` says', () => {
    writeState('thread-w', { backendSessionId: 'sess-week', label: 'W' })
    // One call per 24 h slot, oldest → newest; the newest sits 1 h before `until`.
    writeTranscript(
      'sess-week',
      Array.from({ length: 7 }, (_, i) => usage(UNTIL - (6 - i) * DAY - HOUR, { read: (i + 1) * 10_000 }, `w${i}`))
    )

    const r = buildReport(collect(), { days: 1, until: UNTIL })
    // The 1-day window must not starve the earlier buckets.
    expect(r.headline.cacheReads.sparkline).toEqual([10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000])
    // `today` is the last 24 h — the same window the last slot covers.
    expect(r.headline.cacheReads.today).toBe(70_000)
    // weekAvg is the mean of the seven slots (rendered "7d avg" in the client).
    expect(r.headline.cacheReads.weekAvg).toBe(40_000)
    expect(r.headline.threadAvgPrompt.sparkline).toEqual([10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000])
  })

  it('puts the 24 h ending at `until` in the last sparkline slot', () => {
    writeTranscript('sess-edge', [
      usage(UNTIL, { read: 400 }, 'e0'),
      usage(UNTIL - DAY, { read: 300 }, 'e1'), // exactly on the boundary: still the newest slot
      usage(UNTIL - DAY - 1, { read: 200 }, 'e2'),
      usage(UNTIL - 7 * DAY - 1, { read: 100 }, 'e3') // older than the window: never bucketed
    ])
    const r = buildReport(collect(), { days: 7, until: UNTIL })
    expect(r.headline.cacheReads.sparkline[5]).toBe(200)
    expect(r.headline.cacheReads.sparkline[6]).toBe(700)
    expect(r.headline.cacheReads.today).toBe(700)
  })

  it('gauges a thread against the model window when no window is stored', () => {
    const threadId = 'cccccccc-3333-4333-8333-333333333333'
    const hotId = 'dddddddd-4444-4444-8444-444444444444'
    const otherId = 'eeeeeeee-5555-4555-8555-555555555555'
    writeThreads([
      { id: threadId, label: 'Chat', contextWindow: null },
      { id: hotId, label: 'Hot', contextWindow: null },
      { id: otherId, label: 'Other', contextWindow: null }
    ])
    // No contextWindow in the state file either: the model's window applies.
    writeState(threadId, { backendSessionId: 'sess-m1', label: 'Chat', model: 'anthropic/claude-opus-5-5' })
    writeState(hotId, { backendSessionId: 'sess-m2', label: 'Hot', model: 'claude-sonnet-5' })
    writeState(otherId, { backendSessionId: 'sess-m3', label: 'Other', model: 'local-9b' })
    writeTranscript('sess-m1', [usage(UNTIL - 500, { read: 790_000, write: 10_000 }, 'm1')])
    writeTranscript('sess-m2', [usage(UNTIL - 400, { read: 890_000, write: 10_000 }, 'm2')])
    writeTranscript('sess-m3', [usage(UNTIL - 300, { read: 5_000 }, 'm3')])

    const r = buildReport(collect(), { days: 1, until: UNTIL })
    const row = r.threadsNow.find((t) => t.threadId === threadId)!
    expect(row.contextWindow).toBe(1_000_000)
    expect(row.contextTokens).toBe(800_000)
    expect(r.threadsNow.find((t) => t.threadId === hotId)!.contextWindow).toBe(1_000_000)
    // A non-Claude model resolves no window — the gauge stays hidden.
    expect(r.threadsNow.find((t) => t.threadId === otherId)!.contextWindow).toBeNull()
    // The hot-thread alert uses the same resolved window: 900k / 1M = 90%.
    const alert = r.alerts.find((a) => a.kind === 'hot-thread')!
    expect(alert.items.map((i) => i.threadId)).toEqual([hotId])
    expect(alert.items[0].label).toBe('Hot at 90%')
  })
})

// ── Report worker ────────────────────────────────────────────────────

describe('createContextMetricsWorker', () => {
  it('builds the report off the main thread and keeps the cache across calls', async () => {
    writeState('thread-1', { backendSessionId: 'sess-w', label: 'W' })
    // The worker reports the window ending now, not UNTIL.
    writeTranscript('sess-w', [usage(Date.now() - 1000, { read: 5000 }, 'w1')])
    const worker = createContextMetricsWorker({ dataDir, projectsDir })
    try {
      const r = await worker.report(1)
      expect(r.window.days).toBe(1)
      expect(r.cache.reads).toBe(5_000)
      const again = await worker.report(7)
      expect(again.window.days).toBe(7)
    } finally {
      await worker.close()
    }
  })

  it('shares one in-flight collect between concurrent same-window calls', async () => {
    const worker = createContextMetricsWorker({ dataDir, projectsDir })
    try {
      const a = worker.report(1)
      const b = worker.report(1)
      expect(a).toBe(b)
      await a
    } finally {
      await worker.close()
    }
  })

  it('rejects a failed request and spawns a fresh worker on the next', async () => {
    const marker = path.join(root, 'failed-once')
    const entry = path.join(root, 'flaky-worker.mjs')
    fs.writeFileSync(
      entry,
      `import { parentPort, workerData } from 'node:worker_threads'\n` +
        `import fs from 'node:fs'\n` +
        `parentPort.on('message', (msg) => {\n` +
        `  if (!fs.existsSync(workerData.marker)) { fs.writeFileSync(workerData.marker, '1'); process.exit(1) }\n` +
        `  parentPort.postMessage({ id: msg.id, report: { ok: true } })\n` +
        `})\n`
    )
    const worker = createContextMetricsWorker({ dataDir, projectsDir }, { entry, workerData: { marker } })
    try {
      await expect(worker.report(1)).rejects.toThrow()
      // Next request runs on a fresh worker, which answers.
      await expect(worker.report(1)).resolves.toEqual({ ok: true })
    } finally {
      await worker.close()
    }
  })
})
