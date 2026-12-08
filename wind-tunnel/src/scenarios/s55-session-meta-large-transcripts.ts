// S55 — session meta over large Claude Code transcripts: session-info per
// thread and sessions/tree across all of them, each with the worst /health
// wait while it ran.

import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'
import { probed, removeSeededThreads, seedTranscriptThreads, verdict, type Row } from '../transcripts.js'

export const s55SessionMetaLargeTranscripts: Scenario = {
  id: 's55',
  name: 'session meta over large transcripts',
  description: 'session-info and sessions/tree on 10/80/160 MB transcripts stay fast and never hold /health.',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client } = ctx
    const rows: Row[] = []
    const problems: string[] = []
    const seeded = await seedTranscriptThreads(ctx, 'swt-s55')
    try {
      for (const { label, threadId } of seeded) {
        const m = await probed(client, () => client.get<any>(`/api/threads/${threadId}/session-info`))
        const used = m.result.totalTokens ?? m.result.contextTokens ?? 0
        rows.push({
          size: label,
          op: 'session-info',
          ms: m.durationMs,
          worstHealthMs: m.worstHealthMs,
          detail: `inputTokens=${m.result.inputTokens} total=${used}`,
          budgetMs: 1000
        })
        // The generator gives every assistant line a large cache-read count.
        if (!(m.result.inputTokens + used > 0)) {
          problems.push(`${label}: session-info carried no usage: ${JSON.stringify(m.result)}`)
        }
      }

      const tree = await probed(client, () => client.get<any>('/api/sessions/tree'))
      const body = JSON.stringify(tree.result)
      rows.push({
        size: 'all',
        op: 'sessions/tree',
        ms: tree.durationMs,
        worstHealthMs: tree.worstHealthMs,
        detail: `${(body.length / 1024).toFixed(0)} KB response`,
        budgetMs: 2000
      })
      for (const { label, threadId } of seeded) {
        if (!body.includes(threadId)) problems.push(`${label}: sessions/tree misses the seeded thread`)
      }
    } finally {
      await removeSeededThreads(ctx, seeded)
    }
    return verdict(rows, problems)
  }
}
