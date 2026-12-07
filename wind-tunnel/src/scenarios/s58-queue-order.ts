// S58: three messages sent at once to one thread run one at a time, on each
// backend. The conversation reads message, reply, message, reply, message,
// reply: a turn that released two queued messages would show the third message
// above the reply to the second. The claude-code thread runs the real Agent
// SDK, so its hooks and result arrive in the real order.

import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'

const WORDS = ['one', 'two', 'three']
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const s58QueueOrder: Scenario = {
  id: 's58',
  name: 'Queued Messages Run One at a Time',
  description: 'three queued messages each wait for the reply before them, on claude-code and local-llm',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl } = ctx
    const listed = (await client.get('/api/backends'))?.backends ?? []
    const kinds = ['claude-code', 'local-llm'].filter((k) => listed.some((b: any) => b.kind === k))

    const problems: string[] = []
    const metrics: Record<string, unknown> = {}
    await client.connectWs(['chat'])
    for (const kind of kinds) {
      for (const word of WORDS) {
        await fetch(`${mockLlmUrl}/mock/script`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pattern: `s58-${kind}-${word}`,
            response: `reply ${word}`,
            delayMs: 2000,
            once: true,
            needsTools: true
          })
        })
      }
      const thread = (await client.post('/api/threads', { label: `swt-s58-${kind}`, backend: kind })).thread
      client.drainWs('chat.turn')
      for (const word of WORDS) await client.sendMessage(thread.id, `s58-${kind}-${word}`)

      const turns: string[] = []
      const deadline = Date.now() + 90_000
      const replies = () => turns.filter((t) => t.startsWith('reply')).length
      while (Date.now() < deadline && replies() < WORDS.length) {
        await settle(250)
        for (const m of client.drainWs('chat.turn', (d) => d.threadId === thread.id)) {
          if (m.turn.role === 'user') turns.push(m.turn.content.replace(`s58-${kind}-`, ''))
          if (m.turn.role === 'assistant') turns.push(m.turn.content.trim())
        }
      }
      metrics[kind] = turns
      const expected = WORDS.flatMap((w) => [w, `reply ${w}`])
      if (turns.join('|') !== expected.join('|')) problems.push(`${kind}: ${turns.join(', ') || 'no turns'}`)
      await client.deleteThread(thread.id).catch(() => {})
    }
    client.disconnectWs()

    if (!kinds.length) problems.push('no backend to test')
    return {
      passed: problems.length === 0,
      summary: problems.length ? problems.join('; ') : `message and reply alternate on ${kinds.join(', ')}`,
      metrics,
      samples: client.samples
    }
  }
}
