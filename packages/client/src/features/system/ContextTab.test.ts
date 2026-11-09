import { describe, it, expect, vi } from 'vitest'

vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) }))

import {
  headlineTiles,
  fillPct,
  gaugeColor,
  fmtPct,
  kindColor,
  formatTokens,
  type ContextReport
} from './ContextTab.jsx'

const report: ContextReport = {
  generatedAt: 0,
  window: { days: 1, since: 0, until: 86_400_000 },
  headline: {
    cacheReads: { today: 2_400_000, weekAvg: 2_000_000, sparkline: [1, 2, 3, 4, 5, 6, 7].map((x) => x * 300_000) },
    threadAvgPrompt: { today: 180_000, weekAvg: 200_000, sparkline: [0, 100_000, 200_000, 0, 0, 180_000, 180_000] },
    subagentAvgPrompt: { today: null, weekAvg: 60_000, sparkline: [null, 50_000, null, null, null, null, null] },
    callsToday: 42,
    shareOver400k: 0.13,
    coldRewritesToday: 3,
    coldRewriteTokensToday: 210_000
  },
  cache: {
    files: 12,
    calls: 42,
    reads: 2_400_000,
    writes: 300_000,
    hitRate: 0.89,
    output: 20_000,
    coldRewrites: { idle: { calls: 2, tokens: 140_000 }, other: { calls: 1, tokens: 70_000 }, topSessions: [] }
  },
  kinds: [{ kind: 'thread', sessions: 4, calls: 30, reads: 2_000_000, share: 0.83, avgPrompt: 180_000 }],
  threadsNow: [
    {
      threadId: 't1',
      label: 'Chat',
      membraneId: 'mem',
      sessionId: 's1',
      agentStatus: 'working',
      contextTokens: 175_000,
      contextWindow: 200_000,
      callsToday: 20,
      cacheReadsToday: 1_900_000,
      compactionsToday: 2,
      lastRecycle: { at: 1_000, pre: 190_000, post: 80_000 }
    }
  ],
  overTime: [
    {
      sessionId: 's1',
      kind: 'thread',
      label: 'Chat',
      points: [
        { t: 10_000, prompt: 80_000 },
        { t: 20_000, prompt: 160_000 }
      ],
      recycles: [{ t: 15_000, freed: 110_000 }],
      compactions: [{ t: 18_000, preTokens: 188_000 }]
    }
  ],
  tokensByKind: [{ kind: 'thread', reads: 2_000_000 }],
  tokensByMembrane: [{ membraneId: 'mem', reads: 2_000_000 }],
  topSessions: [{ id: 's1', kind: 'thread', label: 'Chat', calls: 20, reads: 1_900_000, maxPrompt: 175_000 }],
  seenTools: [{ kind: 'thread', tool: 'Read', results: 40, chars: 800_000 }],
  toolCalls: [{ tool: 'Read', calls: 40 }],
  toolCallsTotal: 40,
  optimisations: {
    recycles: {
      count: 1,
      sessions: 1,
      tokensReclaimed: 110_000,
      medianPctFreed: 57.9,
      under5: 0,
      over30: 1,
      byDay: [],
      topSessions: []
    },
    cozempic: {
      passes: 1,
      medianSavedPct: 47.9,
      strategies: [{ name: 'compact-summary-collapse', charsSaved: 10_000_000, messagesAffected: 3583 }]
    },
    toolFilter: { results: 10, hits: 4, trimmedChars: 30_000, rawChars: 100_000 },
    stubs: { supersededChars: 1_200, agedBulkChars: 3_400, images: 1, runs: 1 },
    coldRewrites: { idle: { calls: 2, tokens: 140_000 }, other: { calls: 1, tokens: 70_000 } }
  },
  subagentsByHarness: [
    { harness: 'devin', runs: 3, completed: 2, failed: 1, running: 0, medianDurationMs: 3_600_000, cacheReadsToday: 0 }
  ],
  alerts: [
    {
      kind: 'hot-thread',
      severity: 'error',
      message: '1 thread over 85% of the context window',
      count: 1,
      items: [{ label: 'Chat at 88%', threadId: 't1' }]
    }
  ]
}

describe('ContextTab headline tiles', () => {
  it('builds the three tiles: tokens re-read, thread avg, subagent avg', () => {
    const tiles = headlineTiles(report.headline)
    expect(tiles.map((t) => t.key)).toEqual(['reads', 'thread-avg', 'sub-avg'])
    expect(tiles[0].today).toBe('2.4M')
    expect(tiles[0].vsAvg).toBe('7d avg 2.0M')
    expect(tiles[1].today).toBe('180.0K')
    // A null today renders as an em dash, and missing spark points flatten to 0.
    expect(tiles[2].today).toBe('–')
    expect(tiles[2].spark).toEqual([0, 50_000, 0, 0, 0, 0, 0])
  })
})

describe('ContextTab threads-now gauge', () => {
  it('computes fill percent and the red/amber/green gauge', () => {
    expect(fillPct(report.threadsNow[0])).toBe(88)
    expect(gaugeColor(88)).toBe('#ef4444')
    expect(gaugeColor(70)).toBe('#f59e0b')
    expect(gaugeColor(10)).toBe('#22c55e')
    expect(fillPct({ contextTokens: null, contextWindow: 200_000 })).toBe(0)
    expect(fillPct({ contextTokens: 100, contextWindow: null })).toBe(0)
  })

  it('shows a red gauge at 80% of the resolved window', () => {
    const row = { contextTokens: 800_000, contextWindow: 1_000_000 }
    expect(fillPct(row)).toBe(80)
    expect(gaugeColor(fillPct(row))).toBe('#ef4444')
  })
})

describe('ContextTab formatting', () => {
  it('formats percents, tokens and kind colors', () => {
    expect(fmtPct(0.13)).toBe('13.0%')
    expect(fmtPct(null)).toBe('–')
    expect(formatTokens(2_400_000)).toBe('2.4M')
    expect(kindColor('thread')).toBe('#8b5cf6')
    expect(kindColor('subagent')).toBe('#10b981')
    expect(kindColor('nope')).toBe('#6b7280')
  })
})
