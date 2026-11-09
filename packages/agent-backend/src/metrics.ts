// Context & tool-call metrics — structured telemetry for tool I/O sizing,
// context filter effectiveness, compaction/recycle reclaim, and per-session
// budget tracking.  Emits structured JSON log lines to stdout and keeps
// in-memory aggregates queryable via API.
//
// Backends call the record* functions at instrumentation points.  The
// metrics accumulator lives for the lifetime of the process; session-scoped
// views are derived on read.

export interface ToolCallMetric {
  ts: number
  sessionKey: string
  backendKind: string
  model: string
  toolName: string
  inputChars: number
  outputChars: number
  /** Chars removed by context filter (0 when no filtering occurred). */
  outputTrimmedChars: number
  durationMs: number
  isSubagent: boolean
  /** Harness profile the subagent runs under ('claude' when unset upstream). */
  harness?: string
}

export interface CompactionMetric {
  ts: number
  sessionKey: string
  backendKind: string
  model: string
  preTokens: number
  postTokens: number
  tokensReclaimed: number
  /** 'compaction' = LLM summary, 'recycle' = JSONL prune, 'auto-recycle' = threshold-triggered recycle */
  method: 'compaction' | 'recycle' | 'auto-recycle'
  isSubagent: boolean
  /** Harness profile the subagent runs under ('claude' when unset upstream). */
  harness?: string
  /** Chars the superseded-instructions stub reclaimed before the prune. */
  supersededChars?: number
  /** Chars the aged-bulk stub reclaimed (tool results, big inputs). */
  bulkChars?: number
  /** Image blocks the aged-bulk stub replaced. */
  bulkImages?: number
}

export interface ContextSnapshotMetric {
  ts: number
  sessionKey: string
  backendKind: string
  model: string
  totalTokens: number
  contextWindow: number
  fillPercent: number
}

export interface ContextStrategyMetric {
  ts: number
  sessionKey: string
  backendKind: string
  model: string
  /** Per-strategy breakdown — which strategies fired and what they saved. */
  strategies: Array<{
    name: string
    charsSaved: number
    messagesAffected: number
    messagesRemoved: number
    messagesReplaced: number
  }>
  /** Total chars in conversation before pruning. */
  originalChars: number
  /** Total chars saved by all strategies combined. */
  prunedChars: number
  /** Messages removed entirely. */
  messagesRemoved: number
  /** Messages with content replaced (stubs, truncation). */
  messagesReplaced: number
  /** Pipeline execution time (ms). */
  durationMs: number
}

export interface SessionAggregate {
  sessionKey: string
  backendKind: string
  model: string
  isSubagent: boolean
  toolCalls: number
  totalInputChars: number
  totalOutputChars: number
  totalTrimmedChars: number
  compactions: number
  totalTokensReclaimed: number
  /** Per-tool breakdown: toolName → { calls, inputChars, outputChars, trimmedChars } */
  byTool: Record<string, { calls: number; inputChars: number; outputChars: number; trimmedChars: number }>
  /** Context strategy pipeline runs for this session. */
  strategyRuns: number
  /** Total chars saved by context strategies in this session. */
  strategyCharsSaved: number
  /** Total messages removed by context strategies in this session. */
  strategyMessagesRemoved: number
}

// ---------------------------------------------------------------------------
// Ring buffer — keeps a fixed number of recent entries for the API endpoint.
// ---------------------------------------------------------------------------

class RingBuffer<T> {
  private buf: (T | undefined)[]
  private pos = 0
  private count = 0
  private capacity: number

  constructor(capacity: number) {
    this.capacity = capacity
    this.buf = Array.from<T>({ length: capacity })
  }

  push(item: T): void {
    this.buf[this.pos] = item
    this.pos = (this.pos + 1) % this.capacity
    if (this.count < this.capacity) this.count++
  }

  toArray(): T[] {
    if (this.count < this.capacity) {
      return this.buf.slice(0, this.count) as T[]
    }
    // Wrap: pos → end, then 0 → pos
    return [...this.buf.slice(this.pos), ...this.buf.slice(0, this.pos)] as T[]
  }

  get size(): number {
    return this.count
  }
}

// ---------------------------------------------------------------------------
// Metrics accumulator
// ---------------------------------------------------------------------------

const TOOL_RING_SIZE = 500
const COMPACTION_RING_SIZE = 100
const SNAPSHOT_RING_SIZE = 200
const STRATEGY_RING_SIZE = 100

export interface MetricsAccumulator {
  recordToolCall(m: ToolCallMetric): void
  recordCompaction(m: CompactionMetric): void
  recordContextSnapshot(m: ContextSnapshotMetric): void
  recordContextStrategy(m: ContextStrategyMetric): void
  /** Recent tool-call entries (ring buffer, newest last). */
  recentToolCalls(): ToolCallMetric[]
  /** Recent compaction/recycle entries. */
  recentCompactions(): CompactionMetric[]
  /** Recent context snapshots. */
  recentSnapshots(): ContextSnapshotMetric[]
  /** Recent context strategy pipeline runs. */
  recentContextStrategies(): ContextStrategyMetric[]
  /** Per-session aggregates, keyed by sessionKey. */
  sessionAggregates(): SessionAggregate[]
  /** Global totals across all sessions. */
  globalTotals(): {
    toolCalls: number
    totalInputChars: number
    totalOutputChars: number
    totalTrimmedChars: number
    compactions: number
    totalTokensReclaimed: number
    startedAt: number
    strategyRuns: number
    strategyCharsSaved: number
    strategyMessagesRemoved: number
    /** Per-strategy-name cumulative breakdown */
    byStrategy: Record<string, { runs: number; charsSaved: number; messagesAffected: number }>
  }
}

/** Each log line ends with its time, so a review can read one window from the log. */
const now = (): string => new Date().toISOString()

export function createMetricsAccumulator(): MetricsAccumulator {
  const toolRing = new RingBuffer<ToolCallMetric>(TOOL_RING_SIZE)
  const compactRing = new RingBuffer<CompactionMetric>(COMPACTION_RING_SIZE)
  const snapRing = new RingBuffer<ContextSnapshotMetric>(SNAPSHOT_RING_SIZE)
  const strategyRing = new RingBuffer<ContextStrategyMetric>(STRATEGY_RING_SIZE)

  // Per-session aggregates
  const sessions = new Map<string, SessionAggregate>()
  const startedAt = Date.now()

  // Global counters
  let gToolCalls = 0
  let gInputChars = 0
  let gOutputChars = 0
  let gTrimmedChars = 0
  let gCompactions = 0
  let gTokensReclaimed = 0
  let gStrategyRuns = 0
  let gStrategyCharsSaved = 0
  let gStrategyMessagesRemoved = 0
  const gByStrategy: Record<string, { runs: number; charsSaved: number; messagesAffected: number }> = {}

  function ensureSession(m: {
    sessionKey: string
    backendKind: string
    model: string
    isSubagent: boolean
  }): SessionAggregate {
    let s = sessions.get(m.sessionKey)
    if (!s) {
      s = {
        sessionKey: m.sessionKey,
        backendKind: m.backendKind,
        model: m.model,
        isSubagent: m.isSubagent,
        toolCalls: 0,
        totalInputChars: 0,
        totalOutputChars: 0,
        totalTrimmedChars: 0,
        compactions: 0,
        totalTokensReclaimed: 0,
        byTool: {},
        strategyRuns: 0,
        strategyCharsSaved: 0,
        strategyMessagesRemoved: 0
      }
      sessions.set(m.sessionKey, s)
    }
    // Update model (may change mid-session)
    s.model = m.model
    return s
  }

  function recordToolCall(m: ToolCallMetric): void {
    toolRing.push(m)
    const s = ensureSession(m)

    s.toolCalls++
    s.totalInputChars += m.inputChars
    s.totalOutputChars += m.outputChars
    s.totalTrimmedChars += m.outputTrimmedChars

    const t = s.byTool[m.toolName] ?? { calls: 0, inputChars: 0, outputChars: 0, trimmedChars: 0 }
    t.calls++
    t.inputChars += m.inputChars
    t.outputChars += m.outputChars
    t.trimmedChars += m.outputTrimmedChars
    s.byTool[m.toolName] = t

    gToolCalls++
    gInputChars += m.inputChars
    gOutputChars += m.outputChars
    gTrimmedChars += m.outputTrimmedChars

    // Structured log line
    const tag = m.isSubagent ? 'subagent-tool' : 'tool'
    console.log(
      `[metrics] ${tag} session=${short(m.sessionKey)} model=${m.model} tool=${m.toolName} ` +
        `in=${m.inputChars} out=${m.outputChars} trimmed=${m.outputTrimmedChars} dur=${m.durationMs}ms` +
        `${m.harness ? ` harness=${m.harness}` : ''} at=${now()}`
    )
  }

  function recordCompaction(m: CompactionMetric): void {
    compactRing.push(m)
    const s = ensureSession(m)

    s.compactions++
    s.totalTokensReclaimed += m.tokensReclaimed

    gCompactions++
    gTokensReclaimed += m.tokensReclaimed

    // The stub pass (superseded CLAUDE.md copies, aged bulk) runs before the
    // prune — its savings ride on this line so a review sees both halves.
    const stubs =
      m.supersededChars !== undefined || m.bulkChars !== undefined || m.bulkImages !== undefined
        ? ` superseded=${m.supersededChars ?? 0} bulk=${m.bulkChars ?? 0} images=${m.bulkImages ?? 0}`
        : ''
    console.log(
      `[metrics] ${m.method} session=${short(m.sessionKey)} model=${m.model} ` +
        `pre=${m.preTokens} post=${m.postTokens} reclaimed=${m.tokensReclaimed}` +
        `${m.isSubagent ? ' (subagent)' : ''}${m.harness ? ` harness=${m.harness}` : ''}${stubs} at=${now()}`
    )
  }

  function recordContextSnapshot(m: ContextSnapshotMetric): void {
    snapRing.push(m)
    // No log line — snapshots happen every turn, log only on recycle/compact.
  }

  function recordContextStrategy(m: ContextStrategyMetric): void {
    strategyRing.push(m)

    // Session-level accumulation (strategy runs lack isSubagent — look up)
    const s = sessions.get(m.sessionKey)
    if (s) {
      s.strategyRuns++
      s.strategyCharsSaved += m.prunedChars
      s.strategyMessagesRemoved += m.messagesRemoved
    }

    // Global counters
    gStrategyRuns++
    gStrategyCharsSaved += m.prunedChars
    gStrategyMessagesRemoved += m.messagesRemoved

    // Per-strategy-name breakdown
    for (const strat of m.strategies) {
      const entry = gByStrategy[strat.name] ?? { runs: 0, charsSaved: 0, messagesAffected: 0 }
      entry.runs++
      entry.charsSaved += strat.charsSaved
      entry.messagesAffected += strat.messagesAffected
      gByStrategy[strat.name] = entry
    }

    const savingsPct = m.originalChars > 0 ? ((m.prunedChars / m.originalChars) * 100).toFixed(1) : '0'
    // Per-strategy table: `name:charsSaved:messagesAffected`, `;`-separated.
    const table = m.strategies.map((s) => `${s.name}:${s.charsSaved}:${s.messagesAffected}`).join(';')
    console.log(
      `[metrics] context-strategy session=${short(m.sessionKey)} model=${m.model} ` +
        `saved=${m.prunedChars}chars (${savingsPct}%) removed=${m.messagesRemoved} ` +
        `replaced=${m.messagesReplaced} dur=${m.durationMs}ms` +
        `${table ? ` strategies=${table}` : ''} at=${now()}`
    )
  }

  return {
    recordToolCall,
    recordCompaction,
    recordContextSnapshot,
    recordContextStrategy,
    recentToolCalls: () => toolRing.toArray(),
    recentCompactions: () => compactRing.toArray(),
    recentSnapshots: () => snapRing.toArray(),
    recentContextStrategies: () => strategyRing.toArray(),
    sessionAggregates: () => [...sessions.values()],
    globalTotals: () => ({
      toolCalls: gToolCalls,
      totalInputChars: gInputChars,
      totalOutputChars: gOutputChars,
      totalTrimmedChars: gTrimmedChars,
      compactions: gCompactions,
      totalTokensReclaimed: gTokensReclaimed,
      startedAt,
      strategyRuns: gStrategyRuns,
      strategyCharsSaved: gStrategyCharsSaved,
      strategyMessagesRemoved: gStrategyMessagesRemoved,
      byStrategy: Object.fromEntries(Object.entries(gByStrategy).map(([k, v]) => [k, { ...v }]))
    })
  }
}

/** Shorten a UUID session key to its first 8 chars for log readability. */
function short(key: string): string {
  return key.length > 8 ? key.slice(0, 8) : key
}
