// S26: Subagent Routing — the routing prompt and the tools a thread gets must
// agree.
//
// `agents_spawn` is a Sovereign MCP tool, and every harness gets the same
// Sovereign MCP set (agent-backend mcp/servers.ts). So:
//   A. A local-llm thread's system prompt declares the routing policy, and a
//      ToolSearch for it finds `mcp__sovereign__agents_spawn` (MCP tools are
//      deferred: off the wire until searched).
//   B. A claude-code thread with the same routing gets `agents_spawn`, and its
//      prompt names it as the delegation path.
//
// Self-skips when local-llm backend reports unavailable.

import type { Scenario, ScenarioContext, ScenarioResult } from '../scenario.js'
import { waitForThreadIdle } from '../wait.js'

const skip = (summary: string): ScenarioResult => ({
  passed: true,
  summary,
  metrics: { skipped: true },
  samples: []
})

function is404(err: any): boolean {
  return String(err?.message ?? '').includes('→ 404')
}

const ROUTING = { subagentBackend: 'local-llm', subagentModel: 'test-model-s26' }

async function mockLog(mockLlmUrl: string): Promise<any[]> {
  return (await (await fetch(`${mockLlmUrl}/mock/log`)).json()) as any[]
}

export const s26SubagentRouting: Scenario = {
  id: 's26',
  name: 'Subagent Routing',
  description: 'Routing prompt and subagent tools agree on local-llm and claude-code threads',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl } = ctx
    const metrics: Record<string, unknown> = {}

    let backends: any[]
    try {
      const res = await client.get('/api/backends')
      backends = res?.backends ?? []
    } catch (err: any) {
      if (is404(err)) return skip('skipped — /api/backends not available')
      throw err
    }
    if (!backends.some((b: any) => b.kind === 'local-llm')) {
      return skip('skipped — local-llm backend not enabled')
    }

    const threadIds: string[] = []
    const cleanup = async (result: ScenarioResult): Promise<ScenarioResult> => {
      client.disconnectWs()
      for (const id of threadIds) await client.deleteThread(id).catch(() => {})
      return result
    }
    const fail = (summary: string) => cleanup({ passed: false, summary, metrics, samples: client.samples })
    const createAndSend = async (label: string, extra: Record<string, unknown>): Promise<any> => {
      const created = await client.timed(`create-${label}`, () =>
        client.post('/api/threads', { label: `swt-s26-${label}`, ...ROUTING, ...extra })
      )
      const thread = created?.thread ?? created
      threadIds.push(thread.id)
      await client.timed(`send-${label}`, () => client.sendMessage(thread.id, 's26-routing-test hello'))
      await client.timed(`idle-${label}`, () => waitForThreadIdle(client, thread.id, 30000))
      return thread
    }

    await client.connectWs(['chat', 'threads'])

    // ── A. local-llm thread ──────────────────────────────────────────
    await fetch(`${mockLlmUrl}/mock/log`, { method: 'DELETE' })
    await fetch(`${mockLlmUrl}/mock/scripts`, { method: 'DELETE' })
    await fetch(`${mockLlmUrl}/mock/script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pattern: 's26-routing-test',
        toolUse: { id: 'call_s26_search', name: 'ToolSearch', input: { query: 'spawn a subagent' } },
        once: true,
        needsTools: true
      })
    })
    let local: any
    try {
      local = await createAndSend('local', { backend: 'local-llm' })
    } catch (err: any) {
      return fail(`local-llm thread setup failed: ${err?.message}`)
    }
    const localRequests = (await mockLog(mockLlmUrl)).filter((e) => e.format === 'openai')
    const localSystem = localRequests
      .flatMap((e) => (e.messages ?? []).filter((m: any) => m.role === 'system').map((m: any) => m.content ?? ''))
      .join('\n')
    const localRouting = /subagent routing/i.test(localSystem) && /local-llm/i.test(localSystem)
    metrics.localRouting = localRouting

    // The ToolSearch result fed back to the model names the Sovereign tool.
    const localSpawn = localRequests.some((e) =>
      (e.messages ?? []).some(
        (m: any) => m.role === 'tool' && String(m.content ?? '').includes('mcp__sovereign__agents_spawn')
      )
    )
    metrics.localSpawn = localSpawn

    // ── B. claude-code thread, same routing ──────────────────────────
    await fetch(`${mockLlmUrl}/mock/log`, { method: 'DELETE' })
    try {
      await createAndSend('cc', {})
    } catch (err: any) {
      return fail(`claude-code thread setup failed: ${err?.message}`)
    }
    // The main agent request carries the full tool list; side requests
    // (title generation) carry few or none.
    const main = (await mockLog(mockLlmUrl))
      .filter((e) => e.format === 'anthropic')
      .sort((a, b) => (b.tools?.length ?? 0) - (a.tools?.length ?? 0))[0]
    const ccTools: string[] = (main?.tools ?? []).map((t: any) => t.name)
    const ccSystem: string = main?.system ?? ''
    // The prompt must name the tool the thread actually gets.
    const ccSpawn = ccTools.some((t) => t.endsWith('agents_spawn'))
    const ccRouting = /subagent routing/i.test(ccSystem) && ccSystem.includes('`agents_spawn`')
    metrics.ccToolCount = ccTools.length
    metrics.ccRouting = ccRouting

    const passed = localRouting && localSpawn && ccRouting && ccSpawn
    return cleanup({
      passed,
      summary: passed
        ? `routing OK — local-llm prompt declares routing ✓, local ToolSearch finds agents_spawn ✓, ` +
          `claude-code thread offers agents_spawn and its prompt names it ✓ (${ccTools.length} tools)`
        : `routing mismatch — local routing=${localRouting}, local agents_spawn=${localSpawn}, ` +
          `cc routing prompt=${ccRouting}, cc agents_spawn=${ccSpawn}`,
      metrics,
      samples: client.samples
    })
  }
}
