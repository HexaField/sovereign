// S54 — thread history over large Claude Code transcripts: first load, a
// limit=50 page, cursor pages (HTTP) and the WebSocket history request, each
// with the worst /health wait while it ran.

import { setTimeout as sleep } from 'node:timers/promises'
import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'
import { probed, removeSeededThreads, seedTranscriptThreads, verdict, type Row } from '../transcripts.js'

/** Longer than the route's 5 s history cache. */
const CACHE_EXPIRY_MS = 5500

interface History {
  turns: Array<{ role: string; content: string; timestamp: number }>
  hasMore: boolean
  oldestTimestamp?: number
}

export const s54HistoryLargeTranscripts: Scenario = {
  id: 's54',
  name: 'history over large transcripts',
  description: 'Thread history on 10/80/160 MB transcripts stays fast and never holds /health.',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client } = ctx
    const rows: Row[] = []
    const problems: string[] = []
    const seeded = await seedTranscriptThreads(ctx, 'swt-s54')
    try {
      await client.connectWs(['chat', 'threads'])
      for (const { label, threadId } of seeded) {
        const url = `/api/threads/${threadId}/history`
        const measure = async (op: string, budgetMs: number, call: () => Promise<History>): Promise<History> => {
          const m = await probed(client, call)
          const turns = m.result.turns
          rows.push({
            size: label,
            op,
            ms: m.durationMs,
            worstHealthMs: m.worstHealthMs,
            detail: `${turns.length} turns, hasMore=${m.result.hasMore}`,
            budgetMs
          })
          if (!turns.length) problems.push(`${label} ${op}: no turns`)
          return m.result
        }

        await sleep(CACHE_EXPIRY_MS)
        const first = await measure('first load', 3000, () => client.get<History>(url))
        const page = await measure('limit=50', 1500, () => client.get<History>(`${url}?limit=50`))
        const older = await measure('before (page 2)', 1500, () =>
          client.get<History>(`${url}?before=${page.oldestTimestamp}&limit=50`)
        )
        // What the client's "load older" sends after a first load: a cursor
        // beyond the recent window.
        const deep = await measure('before (past load)', 5000, () =>
          client.get<History>(`${url}?before=${first.oldestTimestamp}&limit=50`)
        )
        const ws = await measure('ws chat.history', 3000, async () => {
          client.wsSend({ type: 'chat.history', threadKey: threadId })
          const msg = await client.waitForWs(
            'chat.session.info',
            60_000,
            (d) => d.threadId === threadId && Array.isArray(d.history)
          )
          return { turns: msg.history, hasMore: msg.hasMore }
        })

        // The pages are consistent with each other.
        const key = (t: History['turns'][number]) => `${t.timestamp} ${t.role} ${t.content.slice(0, 80)}`
        const tail = first.turns.slice(-page.turns.length).map(key)
        if (page.turns.length !== 50) problems.push(`${label}: limit=50 returned ${page.turns.length} turns`)
        if (page.turns.map(key).join('\n') !== tail.join('\n')) {
          problems.push(`${label}: limit=50 page differs from the end of the first load`)
        }
        if (!page.hasMore) problems.push(`${label}: limit=50 reported hasMore=false`)
        for (const [name, p, cursor] of [
          ['page 2', older, page.oldestTimestamp],
          ['past load', deep, first.oldestTimestamp]
        ] as const) {
          if (p.turns.some((t) => t.timestamp >= cursor!)) problems.push(`${label} ${name}: turn at or after cursor`)
        }
        if (ws.turns.length !== first.turns.length) {
          problems.push(`${label}: WS returned ${ws.turns.length} turns, HTTP ${first.turns.length}`)
        }
      }
    } finally {
      client.disconnectWs()
      await removeSeededThreads(ctx, seeded)
    }
    return verdict(rows, problems)
  }
}
