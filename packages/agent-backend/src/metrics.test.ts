import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMetricsAccumulator,
  type ToolCallMetric,
  type CompactionMetric,
  type ContextSnapshotMetric,
  type ContextStrategyMetric,
  type CompletionMetric,
  type TurnMetric
} from './metrics.js'

function toolMetric(overrides: Partial<ToolCallMetric> = {}): ToolCallMetric {
  return {
    ts: Date.now(),
    sessionKey: 'session-1',
    backendKind: 'claude-code',
    model: 'claude-sonnet-4-20250514',
    toolName: 'Read',
    inputChars: 100,
    outputChars: 5000,
    outputTrimmedChars: 0,
    durationMs: 42,
    isSubagent: false,
    ...overrides
  }
}

function compactionMetric(overrides: Partial<CompactionMetric> = {}): CompactionMetric {
  return {
    ts: Date.now(),
    sessionKey: 'session-1',
    backendKind: 'claude-code',
    model: 'claude-sonnet-4-20250514',
    preTokens: 100000,
    postTokens: 40000,
    tokensReclaimed: 60000,
    method: 'compaction',
    isSubagent: false,
    ...overrides
  }
}

function snapshotMetric(overrides: Partial<ContextSnapshotMetric> = {}): ContextSnapshotMetric {
  return {
    ts: Date.now(),
    sessionKey: 'session-1',
    backendKind: 'claude-code',
    model: 'claude-sonnet-4-20250514',
    totalTokens: 80000,
    contextWindow: 200000,
    fillPercent: 40,
    ...overrides
  }
}

describe('MetricsAccumulator', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('starts with zero global totals', () => {
    const m = createMetricsAccumulator()
    const g = m.globalTotals()
    expect(g.toolCalls).toBe(0)
    expect(g.totalInputChars).toBe(0)
    expect(g.totalOutputChars).toBe(0)
    expect(g.totalTrimmedChars).toBe(0)
    expect(g.compactions).toBe(0)
    expect(g.totalTokensReclaimed).toBe(0)
    expect(g.startedAt).toBeGreaterThan(0)
  })

  it('starts with empty ring buffers', () => {
    const m = createMetricsAccumulator()
    expect(m.recentToolCalls()).toEqual([])
    expect(m.recentCompactions()).toEqual([])
    expect(m.recentSnapshots()).toEqual([])
    expect(m.sessionAggregates()).toEqual([])
  })

  it('records tool calls and updates global + session aggregates', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordToolCall(toolMetric({ inputChars: 100, outputChars: 5000, outputTrimmedChars: 200 }))
    m.recordToolCall(toolMetric({ toolName: 'Bash', inputChars: 50, outputChars: 3000, outputTrimmedChars: 0 }))

    const g = m.globalTotals()
    expect(g.toolCalls).toBe(2)
    expect(g.totalInputChars).toBe(150)
    expect(g.totalOutputChars).toBe(8000)
    expect(g.totalTrimmedChars).toBe(200)

    const sessions = m.sessionAggregates()
    expect(sessions).toHaveLength(1)
    expect(sessions[0].toolCalls).toBe(2)
    expect(sessions[0].byTool['Read']).toEqual({ calls: 1, inputChars: 100, outputChars: 5000, trimmedChars: 200 })
    expect(sessions[0].byTool['Bash']).toEqual({ calls: 1, inputChars: 50, outputChars: 3000, trimmedChars: 0 })

    expect(m.recentToolCalls()).toHaveLength(2)
  })

  it('tracks separate sessions independently', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordToolCall(toolMetric({ sessionKey: 'session-A' }))
    m.recordToolCall(toolMetric({ sessionKey: 'session-B', isSubagent: true }))
    m.recordToolCall(toolMetric({ sessionKey: 'session-A' }))

    const sessions = m.sessionAggregates()
    expect(sessions).toHaveLength(2)

    const sA = sessions.find((s) => s.sessionKey === 'session-A')!
    const sB = sessions.find((s) => s.sessionKey === 'session-B')!
    expect(sA.toolCalls).toBe(2)
    expect(sA.isSubagent).toBe(false)
    expect(sB.toolCalls).toBe(1)
    expect(sB.isSubagent).toBe(true)

    expect(m.globalTotals().toolCalls).toBe(3)
  })

  it('records compactions and updates global totals', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordCompaction(compactionMetric({ tokensReclaimed: 60000 }))
    m.recordCompaction(compactionMetric({ tokensReclaimed: 20000 }))

    expect(m.globalTotals().compactions).toBe(2)
    expect(m.globalTotals().totalTokensReclaimed).toBe(80000)
    expect(m.recentCompactions()).toHaveLength(2)

    const sessions = m.sessionAggregates()
    expect(sessions[0].compactions).toBe(2)
    expect(sessions[0].totalTokensReclaimed).toBe(80000)
  })

  it('records context snapshots without log output', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordContextSnapshot(snapshotMetric({ fillPercent: 42.5 }))

    expect(m.recentSnapshots()).toHaveLength(1)
    expect(m.recentSnapshots()[0].fillPercent).toBe(42.5)
    // Snapshots should NOT produce log output (too frequent)
    expect(logSpy).not.toHaveBeenCalled()
  })

  it('emits structured log lines for tool calls', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordToolCall(toolMetric({ toolName: 'Grep', durationMs: 15 }))

    expect(logSpy).toHaveBeenCalledOnce()
    const line = logSpy.mock.calls[0][0] as string
    expect(line).toContain('[metrics] tool ')
    expect(line).toContain('tool=Grep')
    expect(line).toContain('dur=15ms')
    // A time on every line, so a weekly review can pick its window from the log.
    expect(line).toMatch(/ at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it('tags subagent tool calls in log lines', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordToolCall(toolMetric({ isSubagent: true }))

    const line = logSpy.mock.calls[0][0] as string
    expect(line).toContain('[metrics] subagent-tool ')
  })

  it('emits structured log lines for compactions', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordCompaction(compactionMetric({ preTokens: 90000, postTokens: 35000, tokensReclaimed: 55000 }))

    expect(logSpy).toHaveBeenCalledOnce()
    const line = logSpy.mock.calls[0][0] as string
    expect(line).toContain('[metrics] compaction ')
    expect(line).toContain('pre=90000')
    expect(line).toContain('post=35000')
    expect(line).toContain('reclaimed=55000')
    expect(line).toMatch(/ at=\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
  })

  it('ring buffer wraps at capacity and preserves order', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    // Snapshots ring: 200 capacity. Push 210.
    for (let i = 0; i < 210; i++) {
      m.recordContextSnapshot(snapshotMetric({ totalTokens: i }))
    }

    const snaps = m.recentSnapshots()
    expect(snaps).toHaveLength(200)
    // Oldest in buffer should start at 10 (0-9 evicted)
    expect(snaps[0].totalTokens).toBe(10)
    expect(snaps[199].totalTokens).toBe(209)
  })

  it('records context strategy runs and updates global + session aggregates', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    // Ensure the session exists (strategies don't carry isSubagent)
    m.recordToolCall(toolMetric({ sessionKey: 'session-1' }))

    m.recordContextStrategy(
      strategyMetric({
        strategies: [
          { name: 'tool-result-age', charsSaved: 5000, messagesAffected: 3, messagesRemoved: 2, messagesReplaced: 1 },
          { name: 'stale-reads', charsSaved: 2000, messagesAffected: 1, messagesRemoved: 1, messagesReplaced: 0 }
        ],
        originalChars: 50000,
        prunedChars: 7000,
        messagesRemoved: 3,
        messagesReplaced: 1
      })
    )

    const g = m.globalTotals()
    expect(g.strategyRuns).toBe(1)
    expect(g.strategyCharsSaved).toBe(7000)
    expect(g.strategyMessagesRemoved).toBe(3)
    expect(g.byStrategy['tool-result-age']).toEqual({ runs: 1, charsSaved: 5000, messagesAffected: 3 })
    expect(g.byStrategy['stale-reads']).toEqual({ runs: 1, charsSaved: 2000, messagesAffected: 1 })

    const sessions = m.sessionAggregates()
    const s1 = sessions.find((s) => s.sessionKey === 'session-1')!
    expect(s1.strategyRuns).toBe(1)
    expect(s1.strategyCharsSaved).toBe(7000)
    expect(s1.strategyMessagesRemoved).toBe(3)

    expect(m.recentContextStrategies()).toHaveLength(1)
  })

  it('accumulates per-strategy breakdown across multiple runs', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()
    m.recordToolCall(toolMetric({ sessionKey: 'session-1' }))

    m.recordContextStrategy(
      strategyMetric({
        strategies: [
          { name: 'tool-result-age', charsSaved: 3000, messagesAffected: 2, messagesRemoved: 2, messagesReplaced: 0 }
        ],
        prunedChars: 3000,
        messagesRemoved: 2
      })
    )
    m.recordContextStrategy(
      strategyMetric({
        strategies: [
          { name: 'tool-result-age', charsSaved: 1500, messagesAffected: 1, messagesRemoved: 1, messagesReplaced: 0 }
        ],
        prunedChars: 1500,
        messagesRemoved: 1
      })
    )

    const g = m.globalTotals()
    expect(g.strategyRuns).toBe(2)
    expect(g.strategyCharsSaved).toBe(4500)
    expect(g.byStrategy['tool-result-age']).toEqual({ runs: 2, charsSaved: 4500, messagesAffected: 3 })
  })

  it('emits structured log line for context strategy runs', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()
    m.recordToolCall(toolMetric({ sessionKey: 'session-1' }))

    m.recordContextStrategy(
      strategyMetric({
        originalChars: 100000,
        prunedChars: 15000,
        messagesRemoved: 5,
        messagesReplaced: 2,
        durationMs: 12
      })
    )

    // Last log call should contain context-strategy tag
    const lines = logSpy.mock.calls.map((c) => c[0] as string)
    const stratLine = lines.find((l) => l.includes('[metrics] context-strategy'))
    expect(stratLine).toBeDefined()
    expect(stratLine).toContain('saved=15000chars')
    expect(stratLine).toContain('15.0%')
    expect(stratLine).toContain('removed=5')
    expect(stratLine).toContain('replaced=2')
    expect(stratLine).toContain('dur=12ms')
    expect(stratLine).toMatch(/ at=\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
  })

  it('appends the strategy table to the context-strategy log line', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordContextStrategy(
      strategyMetric({
        strategies: [
          {
            name: 'compact-summary-collapse',
            charsSaved: 10716474,
            messagesAffected: 3583,
            messagesRemoved: 3583,
            messagesReplaced: 0
          },
          {
            name: 'tool-use-result-strip',
            charsSaved: 79257,
            messagesAffected: 18,
            messagesRemoved: 18,
            messagesReplaced: 0
          }
        ],
        originalChars: 12163482,
        prunedChars: 10795731,
        messagesRemoved: 3601
      })
    )

    const lines = logSpy.mock.calls.map((c) => c[0] as string)
    const stratLine = lines.find((l) => l.includes('[metrics] context-strategy'))
    expect(stratLine).toBeDefined()
    expect(stratLine).toContain('strategies=compact-summary-collapse:10716474:3583;tool-use-result-strip:79257:18')
    // The review parser takes the first (<digits>%) — the savings pct must stay first.
    expect(stratLine).toMatch(/\] context-strategy .*?\([\d.]+%\)/)
    expect(stratLine).toMatch(/ at=\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
  })

  it('emits harness on subagent tool-call log lines', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordToolCall(toolMetric({ isSubagent: true, harness: 'claude' }))

    const line = logSpy.mock.calls[0][0] as string
    expect(line).toContain('[metrics] subagent-tool ')
    expect(line).toContain('harness=claude')
  })

  it('emits harness on subagent compaction log lines', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()

    m.recordCompaction(compactionMetric({ isSubagent: true, harness: 'claude' }))

    const line = logSpy.mock.calls[0][0] as string
    expect(line).toContain('harness=claude')
  })

  it('returns a copy of byStrategy in globalTotals (no mutation leaks)', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()
    m.recordToolCall(toolMetric({ sessionKey: 'session-1' }))

    m.recordContextStrategy(
      strategyMetric({
        strategies: [
          { name: 'mega-block-trim', charsSaved: 8000, messagesAffected: 1, messagesRemoved: 0, messagesReplaced: 1 }
        ],
        prunedChars: 8000
      })
    )

    const g1 = m.globalTotals()
    // Mutate the returned object — should not affect internal state
    g1.byStrategy['mega-block-trim'].charsSaved = 0

    const g2 = m.globalTotals()
    expect(g2.byStrategy['mega-block-trim'].charsSaved).toBe(8000)
  })
})

function strategyMetric(overrides: Partial<ContextStrategyMetric> = {}): ContextStrategyMetric {
  return {
    ts: Date.now(),
    sessionKey: 'session-1',
    backendKind: 'local-llm',
    model: 'qwen3-8b',
    strategies: [],
    originalChars: 50000,
    prunedChars: 0,
    messagesRemoved: 0,
    messagesReplaced: 0,
    durationMs: 5,
    ...overrides
  }
}

describe('MetricsAccumulator — completions and turns', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  const completion = (overrides: Partial<CompletionMetric> = {}): CompletionMetric => ({
    ts: Date.now(),
    sessionKey: 'session-abcdef123',
    backendKind: 'local-llm',
    model: 'qwen4-35b-a3b',
    isSubagent: false,
    ttftMs: 139,
    durationMs: 900,
    promptTokens: 6374,
    cachedPromptTokens: 6369,
    completionTokens: 40,
    reasoningTokens: 30,
    finishReason: 'stop',
    toolCalls: 0,
    ...overrides
  })

  const turn = (overrides: Partial<TurnMetric> = {}): TurnMetric => ({
    ts: Date.now(),
    sessionKey: 'session-abcdef123',
    backendKind: 'local-llm',
    model: 'qwen4-35b-a3b',
    isSubagent: false,
    completions: 3,
    toolRounds: 2,
    toolCalls: 2,
    durationMs: 4200,
    endCause: 'reply',
    ...overrides
  })

  it('logs one structured line per completion with every measure it has', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()
    m.recordCompletion(completion())
    const line = String(log.mock.calls[0][0])
    expect(line).toMatch(/^\[metrics\] completion session=session- model=qwen4-35b-a3b /)
    for (const part of [
      'ttft=139ms',
      'dur=900ms',
      'prompt=6374',
      'cached=6369',
      'completion=40',
      'reasoning=30',
      'finish=stop',
      'tools=0'
    ]) {
      expect(line).toContain(part)
    }
    expect(m.recentCompletions()).toHaveLength(1)
  })

  it('leaves out of the line what the server did not report', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()
    m.recordCompletion(
      completion({
        ttftMs: undefined,
        cachedPromptTokens: undefined,
        reasoningTokens: undefined,
        finishReason: null,
        isSubagent: true
      })
    )
    const line = String(log.mock.calls[0][0])
    expect(line).toMatch(/^\[metrics\] subagent-completion /)
    expect(line).not.toContain('ttft=')
    expect(line).not.toContain('cached=')
    expect(line).not.toContain('reasoning=')
    expect(line).toContain('finish=none')
  })

  it('logs one line per turn with its rounds and the cause it ended on', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const m = createMetricsAccumulator()
    m.recordTurn(turn({ endCause: 'timeout' }))
    const line = String(log.mock.calls[0][0])
    expect(line).toMatch(/^\[metrics\] turn session=session- model=qwen4-35b-a3b /)
    for (const part of ['completions=3', 'rounds=2', 'tools=2', 'dur=4200ms', 'end=timeout']) {
      expect(line).toContain(part)
    }
    expect(m.recentTurns()).toEqual([expect.objectContaining({ endCause: 'timeout', toolRounds: 2 })])
  })
})
