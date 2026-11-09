// Collection: reads every source the context review needs — transcripts under
// the agent projects dir, session state, threads, `[metrics]` log lines and
// harness run records. Read-only: nothing here writes a byte.
//
// `createContextMetricsStore` keeps a per-transcript parse cache keyed by
// (path, size, mtime): a refresh stats every file but re-reads only the ones
// that grew.

import fs from 'node:fs'
import path from 'node:path'
import type {
  CollectedContext,
  HarnessRun,
  LogMetric,
  ParsedTranscript,
  SessionInfo,
  ThreadInfoLite,
  TranscriptEvent
} from './types.js'

export interface ContextMetricsPaths {
  /** Sovereign data dir (`<data>/agent-backend/…`, `<data>/logs/…`, `<data>/threads.json`). */
  dataDir: string
  /** Claude Code projects dir holding `<encoded-cwd>/<session>.jsonl` transcripts. */
  projectsDir: string
}

// ── Transcript parsing ────────────────────────────────────────────────

/** Parse one JSONL transcript into window-agnostic events, in file order. */
export function parseTranscript(file: string, id: string, size: number, mtimeMs: number): ParsedTranscript {
  const events: TranscriptEvent[] = []
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { path: file, id, size, mtimeMs, events }
  }
  for (const line of text.split('\n')) {
    if (!line) continue
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const t = Date.parse(e?.timestamp ?? '')
    if (!Number.isFinite(t)) continue
    // The SDK's own compaction leaves a boundary entry: Sovereign logs no metric for it.
    if (e.subtype === 'compact_boundary') {
      events.push({ t, kind: 'compact', preTokens: e.compactMetadata?.preTokens ?? 0 })
      continue
    }
    const msg = e.message
    if (!msg || typeof msg !== 'object') continue
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b?.type !== 'tool_use' || !b.id) continue
        events.push({ t, kind: 'tool_use', id: b.id, name: b.name, command: b.input?.command })
      }
    }
    if (msg.role === 'user' && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b?.type !== 'tool_result') continue
        const result =
          typeof b.content === 'string' ? b.content : (b.content ?? []).map((x: any) => x?.text ?? '').join('')
        events.push({ t, kind: 'tool_result', toolUseId: b.tool_use_id, chars: result.length })
      }
    }
    const u = msg.usage
    if (!u) continue
    events.push({
      t,
      kind: 'usage',
      msgId: msg.id,
      input: u.input_tokens ?? 0,
      read: u.cache_read_input_tokens ?? 0,
      write: u.cache_creation_input_tokens ?? 0,
      output: u.output_tokens ?? 0
    })
  }
  return { path: file, id, size, mtimeMs, events }
}

// ── Source readers ────────────────────────────────────────────────────

/** Session state dir → backendSessionId-keyed info. Transcripts carry no kind
 *  or label of their own; the state file says which sessions are subagents. */
export function readSessionInfos(dataDir: string): Map<string, SessionInfo> {
  const out = new Map<string, SessionInfo>()
  const stateDir = path.join(dataDir, 'agent-backend', 'claude-code-state')
  let files: string[]
  try {
    files = fs.readdirSync(stateDir)
  } catch {
    return out
  }
  for (const f of files) {
    if (!f.endsWith('.json')) continue
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(stateDir, f), 'utf8'))
      const d = raw?.data ?? {}
      if (!d.backendSessionId) continue
      const sessionKey = decodeURIComponent(f.slice(0, -'.json'.length))
      out.set(d.backendSessionId, {
        sessionKey,
        kind: d.parentSessionKey ? 'subagent' : 'thread',
        label: d.label,
        parentSessionKey: d.parentSessionKey,
        harness: d.harness,
        model: d.model ?? undefined,
        contextWindow: d.contextWindow,
        lastRecycleAt: d.lastRecycleAt,
        compactionCount: d.compactionCount,
        run: d.run ? { startedAt: d.run.startedAt, done: d.run.done } : undefined
      })
    } catch {
      /* unreadable state file: the session counts as unknown */
    }
  }
  return out
}

/** threads.json (v2) — label, membrane and context window per thread. */
export function readThreads(dataDir: string): ThreadInfoLite[] {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'threads.json'), 'utf8'))
    const threads = Array.isArray(raw?.threads) ? raw.threads : Array.isArray(raw) ? raw : []
    return threads.map((t: any) => ({
      id: t.id,
      label: t.label,
      membraneId: t.membraneId,
      contextWindow: t.contextWindow,
      lastActivity: t.lastActivity,
      agentStatus: t.agentStatus,
      archived: !!t.archived
    }))
  } catch {
    return []
  }
}

const METRIC_LINE = '[metrics] '
const AT_TAIL = / at=(\S+)$/

/** `[metrics]` lines from the server log. Only lines ending ` at=<iso>` carry
 *  a time and can fall in a window; the rest count toward `untimed`. */
export function readLogMetrics(dataDir: string): { metrics: LogMetric[]; untimed: number } {
  const metrics: LogMetric[] = []
  let untimed = 0
  const logFile = path.join(dataDir, 'logs', 'sovereign.stdout.log')
  let text: string
  try {
    text = fs.readFileSync(logFile, 'latin1')
  } catch {
    return { metrics, untimed }
  }
  for (const line of text.split('\n')) {
    if (!line.includes(METRIC_LINE)) continue
    const at = AT_TAIL.exec(line)
    if (!at) {
      untimed++
      continue
    }
    const t = Date.parse(at[1])
    if (!Number.isFinite(t)) continue
    let m: RegExpExecArray | null
    if ((m = /\] (auto-recycle|recycle|compaction) session=(\S+) .*?pre=(\d+) post=(\d+) reclaimed=(\d+)/.exec(line))) {
      const superseded = / superseded=(\d+)/.exec(line)
      const bulk = / bulk=(\d+)/.exec(line)
      const images = / images=(\d+)/.exec(line)
      const harness = / harness=(\S+)/.exec(line)
      const model = / model=(\S+)/.exec(line)
      metrics.push({
        kind: m[1] as 'auto-recycle' | 'recycle' | 'compaction',
        at: t,
        session: m[2],
        ...(m[1] === 'auto-recycle' && model ? { model: model[1] } : {}),
        pre: +m[3],
        post: +m[4],
        reclaimed: +m[5],
        subagent: line.includes('(subagent)'),
        ...(harness ? { harness: harness[1] } : {}),
        ...(superseded ? { superseded: +superseded[1] } : {}),
        ...(bulk ? { bulk: +bulk[1] } : {}),
        ...(images ? { images: +images[1] } : {})
      })
    } else if (
      (m =
        /\] context-strategy session=(\S+) model=(\S+) saved=(\d+)chars \(([\d.]+)%\) removed=(\d+) replaced=(\d+) dur=(\d+)ms/.exec(
          line
        ))
    ) {
      const table: { name: string; charsSaved: number; messagesAffected: number }[] = []
      const stratField = / strategies=(\S+)/.exec(line)
      if (stratField) {
        for (const cell of stratField[1].split(';')) {
          const [name, chars, msgs] = cell.split(':')
          if (name) table.push({ name, charsSaved: +chars || 0, messagesAffected: +msgs || 0 })
        }
      }
      metrics.push({
        kind: 'context-strategy',
        at: t,
        session: m[1],
        model: m[2],
        savedChars: +m[3],
        savedPct: +m[4],
        removed: +m[5],
        replaced: +m[6],
        durationMs: +m[7],
        strategies: table
      })
    } else if (
      (m = /\] (subagent-)?tool session=(\S+) model=(\S+) tool=(\S+) in=(\d+) out=(\d+) trimmed=(\d+) dur=(\d+)ms/.exec(
        line
      ))
    ) {
      const harness = / harness=(\S+)/.exec(line)
      metrics.push({
        kind: m[1] ? 'subagent-tool' : 'tool',
        at: t,
        session: m[2],
        out: +m[6],
        trimmed: +m[7],
        ...(harness ? { harness: harness[1] } : {})
      })
    }
    // Other timed [metrics] lines (context snapshots, …) carry no review data.
  }
  return { metrics, untimed }
}

/** Finished and live non-claude harness runs: `run.json` per run dir, plus the
 *  live index `runs.json` (which only carries key/parent/label/startedAt). */
export function readHarnessRuns(dataDir: string): HarnessRun[] {
  const baseDir = path.join(dataDir, 'agent-backend', 'harness')
  const out: HarnessRun[] = []
  let dirs: string[] = []
  try {
    dirs = fs.readdirSync(baseDir)
  } catch {
    /* no harness dir */
  }
  for (const d of dirs) {
    const file = path.join(baseDir, d, 'run.json')
    try {
      const r = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!r?.sessionKey || !r?.startedAt) continue
      out.push({
        sessionKey: r.sessionKey,
        parentKey: r.parentKey,
        label: r.label,
        harness: r.harness ?? r.adapter ?? 'unknown',
        model: r.model,
        status: r.status ?? 'completed',
        startedAt: r.startedAt,
        endedAt: r.endedAt
      })
    } catch {
      /* not a run dir or unreadable */
    }
  }
  // Live runs hold no run.json yet — runs.json lists them (with just enough to count them).
  try {
    const live: any[] = JSON.parse(fs.readFileSync(path.join(baseDir, 'runs.json'), 'utf8'))
    for (const r of live ?? []) {
      if (!r?.sessionKey || out.some((o) => o.sessionKey === r.sessionKey)) continue
      out.push({
        sessionKey: r.sessionKey,
        parentKey: r.parentKey,
        label: r.label,
        harness: 'unknown',
        status: 'working',
        startedAt: r.startedAt
      })
    }
  } catch {
    /* no live index */
  }
  return out
}

// ── Collect + cache ───────────────────────────────────────────────────

/** One pass over every source. Transcript parses come from the cache when
 *  (path, size, mtime) is unchanged, so a refresh reads only files that grew. */
export function collectContext(opts: ContextMetricsPaths, cache?: Map<string, ParsedTranscript>): CollectedContext {
  const transcripts: ParsedTranscript[] = []
  const seen = new Set<string>()
  let dirs: string[] = []
  try {
    dirs = fs.readdirSync(opts.projectsDir)
  } catch {
    /* no projects dir */
  }
  for (const dir of dirs) {
    const full = path.join(opts.projectsDir, dir)
    let stat
    try {
      stat = fs.statSync(full)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    let files: string[]
    try {
      files = fs.readdirSync(full)
    } catch {
      continue
    }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue
      const file = path.join(full, f)
      let st
      try {
        st = fs.statSync(file)
      } catch {
        continue
      }
      seen.add(file)
      const id = f.slice(0, -'.jsonl'.length)
      const cached = cache?.get(file)
      if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
        transcripts.push(cached)
      } else {
        transcripts.push(parseTranscript(file, id, st.size, st.mtimeMs))
      }
    }
  }
  if (cache) {
    for (const key of [...cache.keys()]) if (!seen.has(key)) cache.delete(key)
    for (const t of transcripts) cache.set(t.path, t)
  }
  const log = readLogMetrics(opts.dataDir)
  return {
    collectedAt: Date.now(),
    sessions: readSessionInfos(opts.dataDir),
    threads: readThreads(opts.dataDir),
    transcripts,
    metrics: log.metrics,
    untimedMetrics: log.untimed,
    harnessRuns: readHarnessRuns(opts.dataDir)
  }
}

export interface ContextMetricsStore {
  collect(): CollectedContext
}

/** Store holding the transcript cache; `collect()` re-reads only what changed. */
export function createContextMetricsStore(opts: ContextMetricsPaths): ContextMetricsStore {
  const cache = new Map<string, ParsedTranscript>()
  return {
    collect: () => collectContext(opts, cache)
  }
}
