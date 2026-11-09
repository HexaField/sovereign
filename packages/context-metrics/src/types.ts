// Types for the context-metrics package: the raw collected material, the
// review aggregation that feeds `bin/sovereign-context-review.mjs`, and the
// report shape `GET /api/system/context` serves.

/** One transcript line's contribution, in file order. Timestamps are ms. */
export type TranscriptEvent =
  | { t: number; kind: 'compact'; preTokens: number }
  | { t: number; kind: 'tool_use'; id: string; name: string; command?: string }
  | { t: number; kind: 'tool_result'; toolUseId?: string; chars: number }
  | { t: number; kind: 'usage'; msgId?: string; input: number; read: number; write: number; output: number }

/** A parsed transcript, cached by (path, size, mtime). */
export interface ParsedTranscript {
  path: string
  /** Transcript id — the file name without `.jsonl`. */
  id: string
  size: number
  mtimeMs: number
  events: TranscriptEvent[]
}

/** What a claude-code session-state file says about a session. */
export interface SessionInfo {
  /** The Sovereign session key (thread id for threads, uuid for subagents). */
  sessionKey: string
  kind: 'thread' | 'subagent' | 'unknown'
  label?: string
  parentSessionKey?: string
  harness?: string
  model?: string
  contextWindow?: number
  lastRecycleAt?: number
  compactionCount?: number
  run?: { startedAt: number; done?: boolean }
}

export interface ThreadInfoLite {
  id: string
  label?: string
  membraneId?: string
  contextWindow?: number
  lastActivity?: number
  agentStatus?: string
  archived?: boolean
}

/** One `[metrics]` line parsed out of the server log. */
export type LogMetric =
  | {
      kind: 'auto-recycle'
      at: number
      session: string
      model?: string
      pre: number
      post: number
      reclaimed: number
      subagent: boolean
      harness?: string
      superseded?: number
      bulk?: number
      images?: number
    }
  | {
      kind: 'recycle' | 'compaction'
      at: number
      session: string
      pre: number
      post: number
      reclaimed: number
      subagent: boolean
      harness?: string
    }
  | {
      kind: 'context-strategy'
      at: number
      session: string
      model?: string
      savedChars: number
      savedPct: number
      removed: number
      replaced: number
      durationMs?: number
      strategies: { name: string; charsSaved: number; messagesAffected: number }[]
    }
  | { kind: 'tool' | 'subagent-tool'; at: number; session: string; out: number; trimmed: number; harness?: string }

/** A finished (or live) non-claude harness run (`run.json` / `runs.json`). */
export interface HarnessRun {
  sessionKey: string
  parentKey: string
  label: string
  harness: string
  model?: string
  status: 'working' | 'queued' | 'completed' | 'failed'
  startedAt: number
  endedAt?: number
}

/** Everything one collection pass reads. All window math happens later. */
export interface CollectedContext {
  collectedAt: number
  sessions: Map<string, SessionInfo>
  threads: ThreadInfoLite[]
  transcripts: ParsedTranscript[]
  metrics: LogMetric[]
  /** `[metrics]` lines with no ` at=<iso>` tail — they cannot fall in a window. */
  untimedMetrics: number
  harnessRuns: HarnessRun[]
}

// ── Review window (the script's aggregation) ──────────────────────────

export const PROMPT_BANDS = [100_000, 200_000, 400_000, Infinity] as const

export interface KindStats {
  sessions: number
  calls: number
  read: number
  write: number
  output: number
  /** Prompt tokens summed per band (<100k / 100–200k / 200–400k / ≥400k). */
  bands: number[]
  /** preTokens of each SDK compaction in the window. */
  compactions: number[]
}

export interface SessionStats {
  id: string
  kind: string
  label?: string
  calls: number
  read: number
  maxPrompt: number
  /** Every in-window call's prompt, for the over-time chart. */
  promptSeries: { t: number; prompt: number }[]
  /** SDK compactions in the window. */
  compactions: { t: number; preTokens: number }[]
}

export interface RecycleEntry {
  session: string
  at: number
  pre: number
  post: number
  reclaimed: number
  subagent: boolean
  harness?: string
}

export interface StrategyEntry {
  session: string
  at: number
  savedPct: number
  savedChars: number
  strategies: { name: string; charsSaved: number; messagesAffected: number }[]
}

export interface ContextReview {
  since: number
  until: number
  files: number
  usage: { calls: number; read: number; write: number; output: number }
  byKind: Map<string, KindStats>
  sessionStats: SessionStats[]
  seen: {
    tools: Map<string, { n: number; chars: number }>
    bash: Map<string, { n: number; chars: number }>
  }
  tools: Map<string, number>
  toolCalls: number
  cold: { idle: { n: number; tok: number }; other: { n: number; tok: number } }
  coldBySession: Map<string, number>
  recycles: RecycleEntry[]
  strategies: StrategyEntry[]
  filter: { results: number; out: number; trimmed: number; hit: number }
  untimedMetrics: number
  stubs: { superseded: number; bulk: number; images: number; runs: number }
}

// ── Endpoint report ───────────────────────────────────────────────────

export interface HeadlineTile {
  /** Rolling 24h value; null when there were no calls. */
  today: number | null
  /** Mean of the seven 24h buckets; null when there were no calls all week. */
  weekAvg: number | null
  /** Seven 24h buckets, oldest first. */
  sparkline: (number | null)[]
}

export interface ThreadNow {
  threadId: string
  label?: string
  membraneId?: string
  sessionId?: string
  model?: string
  agentStatus?: string
  /** Latest in-window call's prompt size. */
  contextTokens: number | null
  contextWindow: number | null
  callsToday: number
  cacheReadsToday: number
  compactionsToday: number
  lastRecycle: { at: number; pre: number | null; post: number | null } | null
}

export interface ContextAlertItem {
  label: string
  sessionId?: string
  threadId?: string
}

/** One alert per kind: `count` covers every offender, `items` names the
 *  worst five so the strip stays one line per problem. */
export interface ContextAlert {
  kind: 'hot-thread' | 'weak-recycle' | 'thrashing-subagent' | 'hidden-session' | 'cold-writes'
  severity: 'warning' | 'error'
  message: string
  count: number
  items: ContextAlertItem[]
}

export interface ContextReport {
  generatedAt: number
  window: { days: number; since: number; until: number }
  headline: {
    cacheReads: HeadlineTile
    threadAvgPrompt: HeadlineTile
    subagentAvgPrompt: HeadlineTile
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
    bandShares: (number | null)[]
    compactions: number
    medianCompactionPreTokens: number | null
  }[]
  threadsNow: ThreadNow[]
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
  bashHeads: { head: string; runs: number; chars: number }[]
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
  alerts: ContextAlert[]
}
