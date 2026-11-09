// Review: replays the collected material through the same state machine the
// original `bin/sovereign-context-review.mjs` ran, over one window
// [since, until]. Keeping the replay verbatim is what lets the bin script
// print byte-identical output on top of this package.

import type { CollectedContext, ContextReview, KindStats, ParsedTranscript, SessionStats } from './types.js'
import { PROMPT_BANDS } from './types.js'

/** A "cold rewrite": a call that writes over 50k tokens to the cache while
 *  reading under 20% of its prompt from it. */
const COLD_WRITE_MIN = 50_000
const COLD_READ_SHARE = 0.2
/** Over 60 minutes since the session's previous call means the cache TTL ran out. */
const IDLE_MS = 3_600_000

const bashHead = (cmd: unknown): string =>
  String(cmd)
    .replace(/^\s*cd\s+\S+\s*(&&|;)\s*/, '')
    .replace(/^(\w+=\S+\s+)+/, '')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(' ')

/** Per-day counters the headline sparklines read, filled during the window pass. */
export interface DayBuckets {
  /** Bucket left edges (ms), oldest first: bucket i covers [bounds[i], bounds[i] + 24 h),
   *  so the last bucket is the 24 h ending at `until`. */
  bounds: number[]
  calls: number[]
  reads: number[]
  promptTokens: number[]
  threadCalls: number[]
  threadPrompt: number[]
  subagentCalls: number[]
  subagentPrompt: number[]
  recycleCount: number[]
  recycleFreed: number[]
}

export function createDayBuckets(days: number, until: number): DayBuckets {
  const bounds = Array.from({ length: days }, (_, i) => until - (days - i) * 86_400_000)
  const zeros = () => bounds.map(() => 0)
  return {
    bounds,
    calls: zeros(),
    reads: zeros(),
    promptTokens: zeros(),
    threadCalls: zeros(),
    threadPrompt: zeros(),
    subagentCalls: zeros(),
    subagentPrompt: zeros(),
    recycleCount: zeros(),
    recycleFreed: zeros()
  }
}

export function bucketIndex(buckets: DayBuckets, t: number): number {
  for (let i = 0; i < buckets.bounds.length; i++) if (t < buckets.bounds[i]) return i - 1
  return buckets.bounds.length - 1
}

export interface BuildReviewOptions {
  days?: number
  until?: number
  /** When given, per-day counters fill during the same pass. */
  buckets?: DayBuckets
}

function kindStats(map: Map<string, KindStats>, k: string): KindStats {
  let s = map.get(k)
  if (!s) {
    s = { sessions: 0, calls: 0, read: 0, write: 0, output: 0, bands: PROMPT_BANDS.map(() => 0), compactions: [] }
    map.set(k, s)
  }
  return s
}

/** Aggregate one transcript's events into the window. */
function replayTranscript(
  t: ParsedTranscript,
  kind: string,
  label: string | undefined,
  since: number,
  review: ContextReview,
  buckets: DayBuckets | undefined
): void {
  const ks = kindStats(review.byKind, kind)
  const ss: SessionStats = {
    id: t.id,
    kind,
    label,
    calls: 0,
    read: 0,
    maxPrompt: 0,
    promptSeries: [],
    compactions: []
  }
  const seenIds = new Set<string>()
  const toolUses = new Map<string, { name: string; command?: string }>()
  let prev: number | undefined

  for (const ev of t.events) {
    // The original script lower-bounds transcript events only — a call stamped
    // past `until` still counts; the log metrics are the bounded side.
    if (ev.kind === 'compact') {
      if (ev.t >= since) {
        ks.compactions.push(ev.preTokens)
        ss.compactions.push({ t: ev.t, preTokens: ev.preTokens })
      }
      continue
    }
    if (ev.kind === 'tool_use') {
      if (ev.t < since || seenIds.has(ev.id)) continue
      seenIds.add(ev.id)
      toolUses.set(ev.id, { name: ev.name, command: ev.command })
      review.toolCalls++
      review.tools.set(ev.name, (review.tools.get(ev.name) ?? 0) + 1)
      continue
    }
    if (ev.kind === 'tool_result') {
      if (ev.t < since) continue
      const use = ev.toolUseId ? toolUses.get(ev.toolUseId) : undefined
      const name = use?.name ?? '?'
      const key = `${kind}\t${name}`
      const a = review.seen.tools.get(key) ?? { n: 0, chars: 0 }
      a.n++
      a.chars += ev.chars
      review.seen.tools.set(key, a)
      if (name === 'Bash') {
        const head = bashHead(use?.command ?? '')
        const b = review.seen.bash.get(head) ?? { n: 0, chars: 0 }
        b.n++
        b.chars += ev.chars
        review.seen.bash.set(head, b)
      }
      continue
    }
    // usage
    if (ev.t < since) {
      prev = ev.t
      continue
    }
    if (ev.msgId && seenIds.has(ev.msgId)) continue
    if (ev.msgId) seenIds.add(ev.msgId)
    const prompt = ev.write + ev.read + ev.input
    review.usage.calls++
    review.usage.read += ev.read
    review.usage.write += ev.write
    review.usage.output += ev.output
    ks.calls++
    ks.read += ev.read
    ks.write += ev.write
    ks.output += ev.output
    ks.bands[PROMPT_BANDS.findIndex((b) => prompt < b)] += prompt
    ss.calls++
    ss.read += ev.read
    ss.promptSeries.push({ t: ev.t, prompt })
    if (prompt > ss.maxPrompt) ss.maxPrompt = prompt
    if (buckets) {
      const bi = bucketIndex(buckets, ev.t)
      if (bi >= 0) {
        buckets.calls[bi]++
        buckets.reads[bi] += ev.read
        buckets.promptTokens[bi] += prompt
        if (kind === 'subagent') {
          buckets.subagentCalls[bi]++
          buckets.subagentPrompt[bi] += prompt
        } else if (kind === 'thread') {
          buckets.threadCalls[bi]++
          buckets.threadPrompt[bi] += prompt
        }
      }
    }
    if (ev.write > COLD_WRITE_MIN && ev.read < COLD_READ_SHARE * prompt) {
      const why = prev === undefined || ev.t - prev > IDLE_MS ? 'idle' : 'other'
      review.cold[why].n++
      review.cold[why].tok += ev.write
      // The script keys on the first 8 chars of the FILE name (`sess-t1.`),
      // not the extension-stripped id — kept verbatim.
      const key = `${t.id}.jsonl`.slice(0, 8)
      review.coldBySession.set(key, (review.coldBySession.get(key) ?? 0) + ev.write)
    }
    prev = ev.t
  }
  if (ss.calls) {
    ks.sessions++
    review.sessionStats.push(ss)
  }
}

export function buildReview(collected: CollectedContext, opts: BuildReviewOptions = {}): ContextReview {
  const until = opts.until ?? Date.now()
  const days = opts.days ?? 7
  const since = until - days * 86_400_000

  const review: ContextReview = {
    since,
    until,
    files: 0,
    usage: { calls: 0, read: 0, write: 0, output: 0 },
    byKind: new Map(),
    sessionStats: [],
    seen: { tools: new Map(), bash: new Map() },
    tools: new Map(),
    toolCalls: 0,
    cold: { idle: { n: 0, tok: 0 }, other: { n: 0, tok: 0 } },
    coldBySession: new Map(),
    recycles: [],
    strategies: [],
    filter: { results: 0, out: 0, trimmed: 0, hit: 0 },
    untimedMetrics: collected.untimedMetrics,
    stubs: { superseded: 0, bulk: 0, images: 0, runs: 0 }
  }

  for (const t of collected.transcripts) {
    if (t.mtimeMs < since) continue
    review.files++
    const info = collected.sessions.get(t.id)
    const kind = info?.kind ?? 'unknown'
    replayTranscript(t, kind, info?.label, since, review, opts.buckets)
  }

  for (const m of collected.metrics) {
    if (m.at < since || m.at > until) continue
    if (m.kind === 'auto-recycle') {
      review.recycles.push({
        session: m.session,
        at: m.at,
        pre: m.pre,
        post: m.post,
        reclaimed: m.reclaimed,
        subagent: m.subagent,
        harness: m.harness
      })
      if (m.superseded !== undefined || m.bulk !== undefined || m.images !== undefined) {
        review.stubs.superseded += m.superseded ?? 0
        review.stubs.bulk += m.bulk ?? 0
        review.stubs.images += m.images ?? 0
        review.stubs.runs++
      }
      if (opts.buckets) {
        const bi = bucketIndex(opts.buckets, m.at)
        if (bi >= 0) {
          opts.buckets.recycleCount[bi]++
          opts.buckets.recycleFreed[bi] += m.reclaimed
        }
      }
    } else if (m.kind === 'context-strategy') {
      review.strategies.push({
        session: m.session,
        at: m.at,
        savedPct: m.savedPct,
        savedChars: m.savedChars,
        strategies: m.strategies
      })
    } else if (m.kind === 'tool' || m.kind === 'subagent-tool') {
      review.filter.results++
      review.filter.out += m.out
      review.filter.trimmed += m.trimmed
      if (m.trimmed > 0) review.filter.hit++
    }
  }

  return review
}
