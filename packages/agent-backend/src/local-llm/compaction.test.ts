import { describe, it, expect } from 'vitest'
import {
  buildCompactionTranscript,
  compactionBudget,
  isHarnessNote,
  latestUserIndex,
  planCompaction
} from './compaction.js'
import { ANNOUNCEMENT_NUDGE } from './announcement.js'
import { CAP_SYNTHESIS_REQUEST, FINAL_ANSWER_REQUEST, type ChatMessage } from './tool-loop.js'

const T = 1_000
const user = (content: string): ChatMessage => ({ role: 'user', content, timestamp: T })
const text = (content: string): ChatMessage => ({ role: 'assistant', content, timestamp: T })
let callSeq = 0
/** One tool round: an assistant call and its result of `tokens` tokens (4 chars a token). */
function round(tokens: number, name = 'Bash'): ChatMessage[] {
  const id = `call_${++callSeq}`
  return [
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id, type: 'function', function: { name, arguments: '{"command":"ls"}' } }],
      timestamp: T
    },
    { role: 'tool', name, tool_call_id: id, content: 'x'.repeat(tokens * 4), timestamp: T }
  ]
}
/** A compaction summary of `chars` chars, a user-role message as compaction writes it. */
const summaryOf = (chars: number): ChatMessage =>
  user(`[CONTEXT COMPACTION — REFERENCE ONLY] ${'s'.repeat(Math.max(0, chars - 40))}`)
const charsOf = (ms: ChatMessage[]) =>
  ms.reduce((n, m) => n + (m.content?.length ?? 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0)

/** Every tool result follows an assistant message that made its call. */
function pairsValid(ms: ChatMessage[]): boolean {
  const open = new Set<string>()
  for (const m of ms) {
    if (m.role === 'assistant') {
      open.clear()
      for (const c of m.tool_calls ?? []) open.add(c.id)
    } else if (m.role === 'tool') {
      if (!m.tool_call_id || !open.has(m.tool_call_id)) return false
    } else open.clear()
  }
  return true
}

describe('compactionBudget', () => {
  it('uses the configured threshold, else window × 0.75; the target is half the window', () => {
    expect(compactionBudget(131072, 98304)).toEqual({
      contextWindow: 131072,
      compactThreshold: 98304,
      target: 65536,
      minReclaim: 6553
    })
    expect(compactionBudget(8192).compactThreshold).toBe(6144)
    // A threshold at or over the window (e.g. the global 49152 on an 8k endpoint) is ignored.
    expect(compactionBudget(8192, 49152).compactThreshold).toBe(6144)
    // A low threshold pulls the target under it.
    expect(compactionBudget(100000, 30000).target).toBe(20000)
  })
})

describe('latestUserIndex', () => {
  it('skips the harness note', () => {
    expect(latestUserIndex([user('a'), text('b'), user(ANNOUNCEMENT_NUDGE)])).toBe(0)
    expect(latestUserIndex([text('b')])).toBe(-1)
  })
})

describe('isHarnessNote', () => {
  it("knows every note the harness writes as a user message, and no one else's", () => {
    for (const note of [ANNOUNCEMENT_NUDGE, FINAL_ANSWER_REQUEST, CAP_SYNTHESIS_REQUEST]) {
      expect(isHarnessNote(user(note))).toBe(true)
      expect(latestUserIndex([user('ask'), text('b'), user(note)])).toBe(0)
    }
    expect(isHarnessNote(user('[CONTEXT COMPACTION — REFERENCE ONLY] earlier work'))).toBe(true)
    expect(isHarnessNote(user('please summarise what you did'))).toBe(false)
    expect(isHarnessNote({ role: 'assistant', content: FINAL_ANSWER_REQUEST, timestamp: T })).toBe(false)
  })
})

describe('planCompaction', () => {
  const budget = compactionBudget(65536, 49152)
  const fixedChars = 42_000 // ~38k-char system prompt + tool schemas

  it('does nothing under the threshold', () => {
    const ms = [user('q'), ...round(20000)]
    expect(planCompaction(ms, { promptTokens: 40000, budget, fixedChars })).toBeNull()
  })

  it('never drops the active request of a long turn; the kept tail keeps its tool pairs', () => {
    // An older turn, then the request, then many tool rounds in the same turn — the case where the
    // old split ran past the request and dropped it.
    const request = user('Explain to me clearly and simply what the state of our plans is.')
    const ms = [user('old ask'), text('old answer'), request]
    for (let i = 0; i < 14; i++) ms.push(...round(3500))
    const prompt = Math.ceil((fixedChars + charsOf(ms)) / 4)
    const plan = planCompaction(ms, { promptTokens: prompt, budget, fixedChars })!
    expect(plan).not.toBeNull()
    expect(plan.kept[0]).toBe(request)
    expect(plan.dropped).not.toContain(request)
    expect(plan.activeRequest).toBe(request)
    expect(pairsValid(plan.kept)).toBe(true)
    // The last round always stays.
    expect(plan.kept.slice(-2)).toEqual(ms.slice(-2))
    expect(plan.postTokens).toBeLessThanOrEqual(budget.target)
    expect(Math.ceil((fixedChars + charsOf(plan.kept)) / 4) + 2048).toBeLessThanOrEqual(budget.target + 100)
  })

  it('before the request, cuts only where a user turn starts', () => {
    const ms: ChatMessage[] = []
    for (let i = 0; i < 6; i++) ms.push(user(`ask ${i}`), ...round(7000), text(`answer ${i}`))
    ms.push(user('now this'))
    const prompt = Math.ceil((fixedChars + charsOf(ms)) / 4)
    const plan = planCompaction(ms, { promptTokens: prompt, budget, fixedChars })!
    expect(plan.kept[0].role).toBe('user')
    expect(plan.kept[plan.kept.length - 1].content).toBe('now this')
  })

  it('does not run when it would free less than the minimum (no re-fire on a big protected tail)', () => {
    // The request plus one huge last round fill the context; only a small message could go.
    const ms = [text('tiny'), user('request'), ...round(8000), ...round(2000), ...round(30000)]
    const prompt = Math.ceil((fixedChars + charsOf(ms)) / 4)
    expect(prompt).toBeGreaterThan(budget.compactThreshold)
    const plan = planCompaction(ms, { promptTokens: prompt, budget, fixedChars })!
    // It can drop the two middle rounds (10k tokens): enough.
    expect(plan).not.toBeNull()
    // Once those are gone (a summary in their place) the same shape frees almost nothing, and the plan is refused.
    const after = [summaryOf(8000), ...plan.kept]
    const prompt2 = Math.ceil((fixedChars + charsOf(after)) / 4)
    expect(planCompaction(after, { promptTokens: prompt2, budget, fixedChars })).toBeNull()
  })

  it('counts a prior summary at the start of the span as replaced, and returns it', () => {
    // A user-role message now; `system` in sessions saved before.
    for (const role of ['user', 'system'] as const) {
      const summary: ChatMessage = { role, content: '[CONTEXT COMPACTION — REFERENCE ONLY] old', timestamp: T }
      const ms = [summary, user('a'), ...round(20000), text('b'), user('c'), ...round(20000), text('d'), user('now')]
      const prompt = Math.ceil((fixedChars + charsOf(ms)) / 4)
      const plan = planCompaction(ms, { promptTokens: prompt, budget, fixedChars })!
      expect(plan.priorSummary).toContain('old')
      expect(plan.dropped).not.toContain(summary)
    }
  })

  it('counts a context reminder as part of its message', () => {
    const ms = [user('a'), ...round(20000), text('b'), user('c'), ...round(20000), text('d'), user('now')]
    const prompt = Math.ceil((fixedChars + charsOf(ms)) / 4)
    const plain = planCompaction(ms, { promptTokens: prompt, budget, fixedChars })!
    // A 10k-token reminder on the first request, which the plan drops: dropping it frees those tokens too.
    const withReminder = ms.map((m) => (m.content === 'a' ? { ...m, reminder: 'r'.repeat(40_000) } : m))
    const reminded = planCompaction(withReminder, { promptTokens: prompt + 10_000, budget, fixedChars })!
    expect(reminded.kept).toEqual(plain.kept)
    expect(reminded.postTokens - plain.postTokens).toBeLessThan(10_000)
  })

  it('never takes a user-role summary for the active request', () => {
    const summary = summaryOf(400)
    expect(latestUserIndex([summary])).toBe(-1)
    expect(latestUserIndex([user('ask'), summary])).toBe(0)
  })
})

// The case: a thread on a 131072-token endpoint (threshold 98304) compacted 22 times in 35 minutes
// against the global 49152, each run freeing 0.6k–15k tokens and landing back over the threshold.
// Logged `[metrics] compaction pre= post=` pairs, in order:
const CASE_LOG: Array<[number, number]> = [
  [49828, 32440],
  [57602, 52341],
  [51219, 50278],
  [64207, 58124],
  [65559, 54020],
  [54266, 46691],
  [51055, 37108],
  [60386, 47666],
  [53794, 47652],
  [58925, 48495],
  [52320, 41933],
  [52497, 43504],
  [57517, 49222],
  [51383, 46097],
  [49574, 41391],
  [52692, 38493],
  [49384, 39762],
  [51575, 39974],
  [55764, 55123],
  [71283, 65479],
  [67407, 52064],
  [53349, 41304]
]

/** Replay the case's context growth through the planner and apply each plan. */
function replay(budget: ReturnType<typeof compactionBudget>) {
  const fixedChars = 42_000
  const fixedTokens = fixedChars / 4
  // Growth between compactions as the log shows it, fed as tool rounds of at most 12k tokens
  // (tool results are capped at 48k chars for the model).
  const growth = [CASE_LOG[0][0] - fixedTokens]
  for (let i = 1; i < CASE_LOG.length; i++) growth.push(Math.max(0, CASE_LOG[i][0] - CASE_LOG[i - 1][1]))
  const request = user('Explain to me clearly and simply what the state of our plans is.')
  let ms: ChatMessage[] = [request]
  const runs: Array<{ pre: number; post: number; roundsSinceLast: number }> = []
  let rounds = 0
  const prompt = () => Math.ceil((fixedChars + charsOf(ms)) / 4)
  for (const g of growth) {
    let left = g
    while (left > 0) {
      const t = Math.min(12000, left)
      left -= t
      ms.push(...round(t))
      rounds++
      const pre = prompt()
      const plan = planCompaction(ms, { promptTokens: pre, budget, fixedChars })
      if (!plan) continue
      expect(plan.kept).toContain(request)
      expect(pairsValid(plan.kept)).toBe(true)
      ms = [summaryOf(7000), ...plan.kept] // the case's summaries ran ~7k chars
      runs.push({ pre, post: prompt(), roundsSinceLast: rounds })
      rounds = 0
    }
  }
  return runs
}

describe('compaction hysteresis: the case replayed', () => {
  it('on the endpoint budget, each run lands at or under half the window and frees a quarter of it', () => {
    const budget = compactionBudget(131072, 98304)
    const runs = replay(budget)
    for (const r of runs) {
      expect(r.pre).toBeGreaterThanOrEqual(budget.compactThreshold)
      expect(r.post).toBeLessThanOrEqual(budget.target)
      expect(r.pre - r.post).toBeGreaterThanOrEqual(budget.compactThreshold - budget.target)
    }
    // ~285k tokens of growth: a run per ~33k regrown, against the 22 the log shows.
    expect(runs.length).toBeLessThanOrEqual(8)
  })

  it('even on the old global budget no run re-fires on the next round', () => {
    const budget = compactionBudget(65536, 49152)
    const runs = replay(budget)
    for (const r of runs) expect(r.post).toBeLessThanOrEqual(budget.target)
    for (const r of runs.slice(1)) expect(r.roundsSinceLast).toBeGreaterThanOrEqual(2)
  })
})

describe('buildCompactionTranscript', () => {
  it('keeps the newest messages when the span is over the limit (head and tail, middle omitted)', () => {
    const ms: ChatMessage[] = [user('FIRST-REQUEST')]
    for (let i = 0; i < 80; i++) ms.push(text(`step ${i} ${'y'.repeat(1500)}`))
    ms.push(user('LATEST-REQUEST explain the plans'))
    const out = buildCompactionTranscript(ms, 40_000)
    expect(out.length).toBeLessThanOrEqual(40_200)
    expect(out).toContain('FIRST-REQUEST')
    expect(out).toContain('LATEST-REQUEST')
    expect(out).toMatch(/\[\.\.\.\d+ messages omitted for brevity\.\.\.\]/)
    expect(out).toContain('step 79')
  })

  it('names tool calls so the summary model sees what ran', () => {
    const out = buildCompactionTranscript(round(10, 'mcp__sovereign__cron_list'))
    expect(out).toContain('mcp__sovereign__cron_list')
  })
})
