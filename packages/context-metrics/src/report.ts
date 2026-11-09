// Report: the JSON `GET /api/system/context` serves — every section the
// Context tab renders, built over the collected material. All numbers are
// tokens; there is no cost figure anywhere.

import type { CollectedContext, ContextAlert, ContextReport, ContextReview, SessionInfo, ThreadNow } from './types.js'
import { defaultContextWindowForModel } from '@sovereign/agent-backend/claude-code/model-catalog'
import { buildReview, createDayBuckets } from './review.js'

const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const share = (a: number, b: number): number | null => (b ? a / b : null)
const avg = (prompt: number, calls: number): number | null => (calls ? prompt / calls : null)

const WEEK_DAYS = 7
/** A thread this far into its context window gets the red gauge. */
const HOT_PCT = 0.85
/** A recycle that freed under this share of the context is flagged. */
const WEAK_RECYCLE = 0.05
/** A subagent with this many SDK compactions in a day is thrashing. */
const THRASH_COMPACTIONS = 3
/** Cold rewrites over this share of all cache writes are flagged. */
const COLD_WRITE_SHARE = 0.3

export interface BuildReportOptions {
  days?: number
  until?: number
}

/**
 * The full Context-tab report. `days` selects the window most sections read
 * (1 or 7); the headline tiles always compare the last 24 h to the 7-day
 * mean, which is why the day buckets cover a week regardless.
 */
export function buildReport(collected: CollectedContext, opts: BuildReportOptions = {}): ContextReport {
  const until = opts.until ?? Date.now()
  const days = opts.days === 1 ? 1 : WEEK_DAYS
  const since = until - days * 86_400_000

  const week = createDayBuckets(WEEK_DAYS, until)
  const review = buildReview(collected, { days, until, buckets: days === WEEK_DAYS ? week : undefined })
  // The headline tiles always compare the last 24 h to the 7-day mean, so a
  // 1-day report fills the buckets in a second, week-wide pass.
  if (days === 1) buildReview(collected, { days: WEEK_DAYS, until, buckets: week })
  const today = days === 1 ? review : buildReview(collected, { days: 1, until })

  // ── Headline tiles ──────────────────────────────────────────────────
  const totalBandTokens = (r: ContextReview) =>
    [...r.byKind.values()].reduce((a, k) => a + k.bands.reduce((x, y) => x + y, 0), 0)
  const over400k = [...today.byKind.values()].reduce((a, k) => a + k.bands[3], 0)

  // ── Threads now ─────────────────────────────────────────────────────
  // Recycle log lines name the session by its 8-char prefix — match each
  // session's Sovereign key (thread id for threads) to the latest line.
  const recycleBySession = new Map<string, { at: number; pre: number; post: number }>()
  for (const r of [...review.recycles].sort((a, b) => a.at - b.at)) recycleBySession.set(r.session, r)
  const stateBySessionKey = new Map<string, SessionInfo>()
  for (const s of collected.sessions.values()) stateBySessionKey.set(s.sessionKey, s)
  const recycleFor = (sessionKey: string): { at: number; pre: number | null; post: number | null } | null => {
    const prefix = sessionKey.slice(0, 8)
    const hit =
      recycleBySession.get(prefix) ?? [...recycleBySession.entries()].find(([k]) => sessionKey.startsWith(k))?.[1]
    if (hit) return { at: hit.at, pre: hit.pre, post: hit.post }
    const st = stateBySessionKey.get(sessionKey)
    return st?.lastRecycleAt ? { at: st.lastRecycleAt, pre: null, post: null } : null
  }

  const todayStatsBySession = new Map<string, { calls: number; reads: number; compactions: number }>()
  for (const s of today.sessionStats) {
    todayStatsBySession.set(s.id, { calls: s.calls, reads: s.read, compactions: s.compactions.length })
  }
  const lastPromptBySession = new Map<string, number>()
  for (const s of today.sessionStats) {
    const last = s.promptSeries[s.promptSeries.length - 1]
    if (last) lastPromptBySession.set(s.id, last.prompt)
  }
  // sessionKey → backendSessionId (the transcript id today's stats key on).
  const transcriptIdBySessionKey = new Map<string, string>()
  for (const [transcriptId, info] of collected.sessions) transcriptIdBySessionKey.set(info.sessionKey, transcriptId)

  const threadsNow: ThreadNow[] = collected.threads
    .filter((t) => !t.archived)
    .map((t) => {
      const info = stateBySessionKey.get(t.id)
      const transcriptId = transcriptIdBySessionKey.get(t.id)
      const calls = transcriptId ? todayStatsBySession.get(transcriptId) : undefined
      const contextTokens = transcriptId ? (lastPromptBySession.get(transcriptId) ?? null) : null
      return {
        threadId: t.id,
        label: t.label,
        membraneId: t.membraneId,
        sessionId: transcriptId,
        model: info?.model,
        agentStatus: t.agentStatus,
        contextTokens,
        // The window the backend actually runs with: the thread's stored
        // override, else the session's, else the model's native window.
        contextWindow: t.contextWindow ?? info?.contextWindow ?? defaultContextWindowForModel(info?.model),
        callsToday: calls?.calls ?? 0,
        cacheReadsToday: calls?.reads ?? 0,
        compactionsToday: calls?.compactions ?? 0,
        lastRecycle: recycleFor(t.id)
      }
    })
    .sort((a, b) => (b.contextTokens ?? -1) - (a.contextTokens ?? -1))

  // ── Context over time: top 5 sessions by reads ─────────────────────
  const overTime = [...review.sessionStats]
    .sort((a, b) => b.read - a.read)
    .slice(0, 5)
    .map((s) => {
      const info = collected.sessions.get(s.id)
      const prefix = (info?.sessionKey ?? s.id).slice(0, 8)
      return {
        sessionId: s.id,
        kind: s.kind,
        label: s.label,
        points: s.promptSeries,
        recycles: review.recycles.filter((r) => r.session === prefix).map((r) => ({ t: r.at, freed: r.reclaimed })),
        compactions: s.compactions
      }
    })

  // ── Where the tokens go ─────────────────────────────────────────────
  const threadById = new Map(collected.threads.map((t) => [t.id, t]))
  const membraneOf = (sessionId: string): string | null => {
    const info = collected.sessions.get(sessionId)
    if (!info) return null
    const key = info.kind === 'subagent' ? info.parentSessionKey : info.sessionKey
    return (key ? threadById.get(key)?.membraneId : undefined) ?? null
  }
  const byMembrane = new Map<string | null, number>()
  for (const s of review.sessionStats) {
    const m = membraneOf(s.id)
    byMembrane.set(m, (byMembrane.get(m) ?? 0) + s.read)
  }

  // ── Optimisations ───────────────────────────────────────────────────
  const freedShare = review.recycles.map((r) => (r.pre ? (r.reclaimed / r.pre) * 100 : 0))
  const recyclesBySession = new Map<string, number>()
  for (const r of review.recycles) recyclesBySession.set(r.session, (recyclesBySession.get(r.session) ?? 0) + 1)
  const strategyTotals = new Map<string, { charsSaved: number; messagesAffected: number }>()
  for (const s of review.strategies)
    for (const st of s.strategies) {
      const a = strategyTotals.get(st.name) ?? { charsSaved: 0, messagesAffected: 0 }
      a.charsSaved += st.charsSaved
      a.messagesAffected += st.messagesAffected
      strategyTotals.set(st.name, a)
    }

  // ── Subagents by harness ────────────────────────────────────────────
  // Claude children read their harness from the session state ('claude' when
  // spawned before the field existed); non-claude runs read `run.json`.
  const harnessAgg = new Map<
    string,
    { runs: number; completed: number; failed: number; running: number; durations: number[] }
  >()
  const harnessEntry = (h: string) => {
    let e = harnessAgg.get(h)
    if (!e) {
      e = { runs: 0, completed: 0, failed: 0, running: 0, durations: [] }
      harnessAgg.set(h, e)
    }
    return e
  }
  for (const r of collected.harnessRuns) {
    if (r.startedAt < since || r.startedAt > until) continue
    const e = harnessEntry(r.harness)
    e.runs++
    if (r.status === 'completed') e.completed++
    else if (r.status === 'failed') e.failed++
    else e.running++
    if (r.endedAt) e.durations.push(r.endedAt - r.startedAt)
  }
  const todayStatsByTranscript = new Map(today.sessionStats.map((s) => [s.id, s]))
  for (const info of collected.sessions.values()) {
    if (info.kind !== 'subagent' || !info.run || info.run.startedAt < since || info.run.startedAt > until) continue
    const e = harnessEntry(info.harness ?? 'claude')
    e.runs++
    if (info.run.done) e.completed++
    else e.running++
  }
  const readsByHarness = new Map<string, number>()
  for (const [id, info] of collected.sessions) {
    if (info.kind !== 'subagent') continue
    const s = todayStatsByTranscript.get(id)
    if (!s) continue
    const h = info.harness ?? 'claude'
    readsByHarness.set(h, (readsByHarness.get(h) ?? 0) + s.read)
  }

  // ── Alerts ──────────────────────────────────────────────────────────
  // One alert per kind: `count` covers every offender while `items` names
  // the worst five (highest `rank` first), so 16 weak recycles collapse to
  // one line instead of sixteen.
  const flagged = new Map<
    ContextAlert['kind'],
    { rank: number; label: string; sessionId?: string; threadId?: string }[]
  >()
  const flag = (
    kind: ContextAlert['kind'],
    item: { rank: number; label: string; sessionId?: string; threadId?: string }
  ) => {
    const list = flagged.get(kind) ?? []
    list.push(item)
    flagged.set(kind, list)
  }

  for (const t of threadsNow) {
    if (t.contextTokens != null && t.contextWindow && t.contextTokens / t.contextWindow >= HOT_PCT) {
      flag('hot-thread', {
        rank: t.contextTokens / t.contextWindow,
        label: `${t.label ?? t.threadId} at ${Math.round((t.contextTokens / t.contextWindow) * 100)}%`,
        threadId: t.threadId,
        sessionId: t.sessionId
      })
    }
  }
  for (const r of review.recycles) {
    if (r.pre > 0 && r.reclaimed / r.pre < WEAK_RECYCLE) {
      const info = [...collected.sessions.values()].find((s) => s.sessionKey.startsWith(r.session))
      flag('weak-recycle', {
        // Worst = smallest freed share.
        rank: -(r.reclaimed / r.pre),
        label: `${info?.label ?? r.session} freed ${((r.reclaimed / r.pre) * 100).toFixed(1)}%`,
        sessionId: r.session
      })
    }
  }
  for (const s of today.sessionStats) {
    if (s.kind === 'subagent' && s.compactions.length >= THRASH_COMPACTIONS) {
      flag('thrashing-subagent', {
        rank: s.compactions.length,
        label: `${s.label ?? s.id.slice(0, 8)} compacted ${s.compactions.length} times`,
        sessionId: s.id
      })
    }
  }
  // A hidden session: parentless, not a thread in threads.json (archived
  // counts), and its transcript took a call inside the window. Stale state
  // files with no activity — leftovers of a fixed bug — stay silent.
  const activeInWindow = new Set(review.sessionStats.map((s) => s.id))
  for (const [transcriptId, info] of collected.sessions) {
    if (info.kind !== 'subagent' && !threadById.has(info.sessionKey) && activeInWindow.has(transcriptId)) {
      flag('hidden-session', { rank: 0, label: info.label ?? info.sessionKey, sessionId: info.sessionKey })
    }
  }

  const plural = (n: number, one: string, many?: string) => `${n} ${n === 1 ? one : (many ?? `${one}s`)}`
  const alerts: ContextAlert[] = []
  const emit = (kind: ContextAlert['kind'], severity: ContextAlert['severity'], message: (count: number) => string) => {
    const items = flagged.get(kind)
    if (!items?.length) return
    items.sort((a, b) => b.rank - a.rank)
    alerts.push({
      kind,
      severity,
      message: message(items.length),
      count: items.length,
      items: items.slice(0, 5).map(({ rank: _rank, ...rest }) => rest)
    })
  }
  emit('hot-thread', 'error', (n) => `${plural(n, 'thread')} over ${Math.round(HOT_PCT * 100)}% of the context window`)
  emit(
    'weak-recycle',
    'warning',
    (n) =>
      `${plural(n, 'recycle')} freed under ${Math.round(WEAK_RECYCLE * 100)}% ${days === 1 ? 'today' : 'this week'}`
  )
  emit('thrashing-subagent', 'warning', (n) => `${plural(n, 'subagent')} compacted ${THRASH_COMPACTIONS}+ times today`)
  emit(
    'hidden-session',
    'warning',
    (n) => `${plural(n, 'session')} ${n === 1 ? 'belongs' : 'belong'} to no thread and cannot run`
  )
  const coldTok = review.cold.idle.tok + review.cold.other.tok
  if (review.usage.write > 0 && coldTok / review.usage.write > COLD_WRITE_SHARE) {
    alerts.push({
      kind: 'cold-writes',
      severity: 'warning',
      message: `Cold rewrites are ${((coldTok / review.usage.write) * 100).toFixed(1)}% of all cache writes this window`,
      count: 1,
      items: []
    })
  }

  return {
    generatedAt: collected.collectedAt,
    window: { days, since, until },
    headline: {
      cacheReads: {
        today: today.usage.read,
        weekAvg: week.reads.reduce((a, b) => a + b, 0) / WEEK_DAYS,
        sparkline: [...week.reads]
      },
      threadAvgPrompt: {
        today: avg(
          [...(today.byKind.get('thread')?.bands ?? [])].reduce((a, b) => a + b, 0),
          today.byKind.get('thread')?.calls ?? 0
        ),
        weekAvg: avg(
          week.threadPrompt.reduce((a, b) => a + b, 0),
          week.threadCalls.reduce((a, b) => a + b, 0)
        ),
        sparkline: week.threadPrompt.map((p, i) => (week.threadCalls[i] ? p / week.threadCalls[i] : null))
      },
      subagentAvgPrompt: {
        today: avg(
          [...(today.byKind.get('subagent')?.bands ?? [])].reduce((a, b) => a + b, 0),
          today.byKind.get('subagent')?.calls ?? 0
        ),
        weekAvg: avg(
          week.subagentPrompt.reduce((a, b) => a + b, 0),
          week.subagentCalls.reduce((a, b) => a + b, 0)
        ),
        sparkline: week.subagentPrompt.map((p, i) => (week.subagentCalls[i] ? p / week.subagentCalls[i] : null))
      },
      callsToday: today.usage.calls,
      shareOver400k: share(over400k, totalBandTokens(today)),
      coldRewritesToday: today.cold.idle.n + today.cold.other.n,
      coldRewriteTokensToday: today.cold.idle.tok + today.cold.other.tok
    },
    cache: {
      files: review.files,
      calls: review.usage.calls,
      reads: review.usage.read,
      writes: review.usage.write,
      hitRate: share(review.usage.read, review.usage.read + review.usage.write),
      output: review.usage.output,
      coldRewrites: {
        idle: { calls: review.cold.idle.n, tokens: review.cold.idle.tok },
        other: { calls: review.cold.other.n, tokens: review.cold.other.tok },
        topSessions: [...review.coldBySession]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([id, tokens]) => ({ id, tokens }))
      }
    },
    kinds: [...review.byKind]
      .sort((a, b) => b[1].read - a[1].read)
      .map(([k, s]) => {
        const total = s.bands.reduce((a, b) => a + b, 0)
        return {
          kind: k,
          sessions: s.sessions,
          calls: s.calls,
          reads: s.read,
          share: share(s.read, review.usage.read),
          avgPrompt: avg(total, s.calls),
          bandShares: s.bands.map((b) => share(b, total)),
          compactions: s.compactions.length,
          medianCompactionPreTokens: s.compactions.length ? median(s.compactions) : null
        }
      }),
    threadsNow,
    overTime,
    tokensByKind: [...review.byKind]
      .sort((a, b) => b[1].read - a[1].read)
      .map(([kind, s]) => ({ kind, reads: s.read })),
    tokensByMembrane: [...byMembrane].sort((a, b) => b[1] - a[1]).map(([membraneId, reads]) => ({ membraneId, reads })),
    topSessions: [...review.sessionStats]
      .sort((a, b) => b.read - a.read)
      .slice(0, 10)
      .map((s) => {
        const info = collected.sessions.get(s.id)
        return {
          id: s.id,
          kind: s.kind,
          label: s.label,
          parent: info?.parentSessionKey
            ? (stateBySessionKey.get(info.parentSessionKey)?.label ?? info.parentSessionKey.slice(0, 8))
            : undefined,
          calls: s.calls,
          reads: s.read,
          maxPrompt: s.maxPrompt
        }
      }),
    seenTools: [...review.seen.tools]
      .sort((x, y) => y[1].chars - x[1].chars)
      .slice(0, 15)
      .map(([key, a]) => {
        const [kind, tool] = key.split('\t')
        return { kind, tool, results: a.n, chars: a.chars }
      }),
    bashHeads: [...review.seen.bash]
      .sort((x, y) => y[1].chars - x[1].chars)
      .slice(0, 10)
      .map(([head, a]) => ({ head, runs: a.n, chars: a.chars })),
    toolCalls: [...review.tools]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([tool, calls]) => ({ tool, calls })),
    toolCallsTotal: review.toolCalls,
    optimisations: {
      recycles: {
        count: review.recycles.length,
        sessions: recyclesBySession.size,
        tokensReclaimed: review.recycles.reduce((a, r) => a + r.reclaimed, 0),
        medianPctFreed: freedShare.length ? median(freedShare) : null,
        under5: freedShare.filter((s) => s < 5).length,
        over30: freedShare.filter((s) => s >= 30).length,
        byDay: week.bounds.map((start, i) => ({ start, count: week.recycleCount[i], freed: week.recycleFreed[i] })),
        topSessions: [...recyclesBySession]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([session, count]) => ({ session, count }))
      },
      cozempic: {
        passes: review.strategies.length,
        medianSavedPct: review.strategies.length ? median(review.strategies.map((s) => s.savedPct)) : null,
        strategies: [...strategyTotals]
          .sort((a, b) => b[1].charsSaved - a[1].charsSaved)
          .map(([name, v]) => ({ name, ...v }))
      },
      toolFilter: {
        results: review.filter.results,
        hits: review.filter.hit,
        trimmedChars: review.filter.trimmed,
        rawChars: review.filter.out
      },
      stubs: review.stubs.runs
        ? {
            supersededChars: review.stubs.superseded,
            agedBulkChars: review.stubs.bulk,
            images: review.stubs.images,
            runs: review.stubs.runs
          }
        : null,
      coldRewrites: {
        idle: { calls: review.cold.idle.n, tokens: review.cold.idle.tok },
        other: { calls: review.cold.other.n, tokens: review.cold.other.tok }
      }
    },
    subagentsByHarness: [...harnessAgg]
      .sort((a, b) => b[1].runs - a[1].runs)
      .map(([harness, e]) => ({
        harness,
        runs: e.runs,
        completed: e.completed,
        failed: e.failed,
        running: e.running,
        medianDurationMs: e.durations.length ? median(e.durations) : null,
        cacheReadsToday: readsByHarness.get(harness) ?? 0
      })),
    alerts
  }
}
