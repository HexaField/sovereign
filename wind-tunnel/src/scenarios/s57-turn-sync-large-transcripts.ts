// S57 — turns on large Claude Code transcripts: what every other request waits
// while a turn runs and the history log syncs after its result.
//
// Apart from s54 and s55 because those only read: here real turns go through
// the CLI, which appends to the transcript, so each result runs the sync.

import { setTimeout as sleep } from 'node:timers/promises'
import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'
import {
  historyLogWith,
  probed,
  removeSeededThreads,
  seedTranscriptThreads,
  TRANSCRIPT_SIZES,
  verdict,
  type Row
} from '../transcripts.js'
import { waitForThreadIdle } from '../wait.js'

const TURNS = 4

export const s57TurnSyncLargeTranscripts: Scenario = {
  id: 's57',
  name: 'turns on large transcripts',
  description: 'Finished turns on 80/160 MB threads reach the history log and never hold /health.',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client } = ctx
    const rows: Row[] = []
    const problems: string[] = []
    const seeded = await seedTranscriptThreads(
      ctx,
      'swt-s57',
      TRANSCRIPT_SIZES.filter((s) => s.label !== '10MB')
    )
    try {
      await client.connectWs(['chat', 'threads'])
      for (const { label, threadId } of seeded) {
        for (let turn = 1; turn <= TURNS; turn++) {
          const marker = `s57-${label}-turn-${turn}-${Date.now()}`
          // A status left over from an earlier turn would end the idle wait at once.
          client.drainWs('chat.status')
          const m = await probed(client, async () => {
            const start = performance.now()
            await client.sendMessage(threadId, marker)
            const idle = await waitForThreadIdle(client, threadId, 120_000)
            const idleMs = performance.now() - start
            const log = await historyLogWith(ctx, threadId, marker)
            // Whatever else follows a result still counts against the turn.
            await sleep(1500)
            return { idle, idleMs, log }
          })
          const { idle, idleMs, log } = m.result
          if (!idle) problems.push(`${label} turn ${turn}: no idle`)
          const copies = log.filter((line) => line.includes(marker) && line.includes('"role":"user"')).length
          if (copies !== 1) problems.push(`${label} turn ${turn}: prompt ${copies} times in the history log`)
          rows.push({
            size: label,
            op: `turn ${turn}`,
            ms: idleMs,
            worstHealthMs: m.worstHealthMs,
            detail: `history log ${log.length} entries`,
            budgetMs: 30_000
          })
        }
      }
    } finally {
      await removeSeededThreads(ctx, seeded)
    }
    return verdict(rows, problems)
  }
}
