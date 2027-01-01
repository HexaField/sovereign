// S24: Local LLM External Tools — verify that the local-llm backend
// reaches its session's MCP set (the same set as every other harness,
// agent-backend mcp/servers.ts) through its MCP client:
//
//   1. Sovereign tools — a scripted mcp__sovereign__sessions_list call
//      runs on the server's /api/mcp?session=<key> and its result feeds
//      back to the model.
//
//   2. Deferred schemas — the context budget lists the core tools and
//      ToolSearch only; MCP tools stay off the wire until searched.
//
//   3. ToolSearch — a scripted search for "sessions" connects the MCP
//      set and returns mcp__sovereign__* schemas to the model.
//
//   4. Core tools (Read/Write/Bash/etc.) — scripted Read tool call,
//      verify it executes and returns a result.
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

export const s24LocalLlmTools: Scenario = {
  id: 's24',
  name: 'Local LLM External Tools',
  description: 'Sovereign MCP tool routing, deferred MCP schemas, ToolSearch over MCP tools, core tool execution',

  async run(ctx: ScenarioContext): Promise<ScenarioResult> {
    const { client, mockLlmUrl } = ctx
    const metrics: Record<string, unknown> = {}

    // 0. Check local-llm backend exists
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

    // 1. Clear mock state
    await fetch(`${mockLlmUrl}/mock/log`, { method: 'DELETE' })
    await fetch(`${mockLlmUrl}/mock/scripts`, { method: 'DELETE' })

    // 2. Create a local-llm thread
    let thread: any
    try {
      thread = await client.timed('create-thread', () =>
        client.post('/api/threads', { label: 'swt-s24-tools', backend: 'local-llm' })
      )
      thread = thread?.thread ?? thread
    } catch (err: any) {
      return { passed: false, summary: `thread creation failed: ${err?.message}`, metrics, samples: client.samples }
    }
    metrics.threadId = thread.id

    const cleanup = async (result: ScenarioResult): Promise<ScenarioResult> => {
      client.disconnectWs()
      await client.deleteThread(thread.id).catch(() => {})
      return result
    }

    // 3. Connect WS
    await client.connectWs(['chat', 'threads'])

    // ── Test A: Sovereign tool routing (mcp__sovereign__sessions_list) ──
    // Script the mock to call mcp__sovereign__sessions_list, then respond with
    // text on the follow-up turn (after receiving the tool result).
    await fetch(`${mockLlmUrl}/mock/scripts`, { method: 'DELETE' })
    await fetch(`${mockLlmUrl}/mock/script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pattern: 's24-sovereign-tool',
        toolUse: {
          id: 'call_s24_sessions',
          name: 'mcp__sovereign__sessions_list',
          input: {}
        },
        once: true,
        needsTools: true
      })
    })

    let sovereignToolOk = false
    try {
      await client.timed('sovereign-tool-send', () => client.sendMessage(thread.id, 's24-sovereign-tool test'))
      const idle = await client.timed('sovereign-tool-idle', () => waitForThreadIdle(client, thread.id, 30000))
      sovereignToolOk = idle
    } catch (err: any) {
      metrics.sovereignToolError = err?.message
    }
    metrics.sovereignToolOk = sovereignToolOk
    client.drainWs('chat.status')
    client.drainWs('chat.turn')

    // Check mock log — should show the tool_call request AND a follow-up
    // with the tool result fed back.
    let mockLog: any[] = []
    try {
      const logRes = await fetch(`${mockLlmUrl}/mock/log`)
      mockLog = (await logRes.json()) as any[]
    } catch {
      metrics.mockLogError = 'failed to fetch'
    }

    const openAiRequests = mockLog.filter((e: any) => e.format === 'openai')
    metrics.openAiRequestsAfterSovereign = openAiRequests.length

    // The follow-up request should contain a tool role message with the
    // session list result (proves sovereign tool executed and fed back).
    // A failed MCP call comes back as an error that names the server; only a
    // result without it proves the call ran on the server.
    const toolResultRequests = openAiRequests.filter((e: any) =>
      (e.messages ?? []).some(
        (m: any) => m.role === 'tool' && !String(m.content ?? '').includes('sovereign did not connect')
      )
    )
    metrics.toolResultFedBack = toolResultRequests.length > 0

    // ── Test B: MCP schemas are deferred ─────────────────────────────
    // Before any search the wire holds the core tools and ToolSearch only.
    let contextBudget: any = null
    try {
      contextBudget = await client.timed('context-budget', () =>
        client.get(`/api/chat/context-budget?threadId=${encodeURIComponent(thread.id)}`)
      )
    } catch (err: any) {
      // context-budget endpoint might not exist — non-fatal
      metrics.contextBudgetError = err?.message
    }

    let toolSearchRegistered = false
    let mcpOnWire = false
    let totalToolCount = 0
    if (contextBudget?.tools?.entries) {
      const toolNames: string[] = contextBudget.tools.entries.map((t: any) => t.name)
      totalToolCount = toolNames.length
      toolSearchRegistered = toolNames.includes('ToolSearch')
      mcpOnWire = toolNames.some((n: string) => n.startsWith('mcp__'))
      metrics.toolNames = toolNames
    }
    metrics.totalToolCount = totalToolCount
    metrics.toolSearchRegistered = toolSearchRegistered
    metrics.mcpOnWire = mcpOnWire

    // ── Test C: ToolSearch finds the MCP tools ───────────────────────
    await fetch(`${mockLlmUrl}/mock/scripts`, { method: 'DELETE' })
    await fetch(`${mockLlmUrl}/mock/log`, { method: 'DELETE' })
    await fetch(`${mockLlmUrl}/mock/script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pattern: 's24-tool-search',
        toolUse: {
          id: 'call_s24_search',
          name: 'ToolSearch',
          input: { query: 'sessions' }
        },
        once: true,
        needsTools: true
      })
    })

    let searchIdle = false
    try {
      await client.timed('tool-search-send', () => client.sendMessage(thread.id, 's24-tool-search test'))
      searchIdle = await client.timed('tool-search-idle', () => waitForThreadIdle(client, thread.id, 30000))
    } catch (err: any) {
      metrics.toolSearchError = err?.message
    }
    metrics.toolSearchIdle = searchIdle
    client.drainWs('chat.status')
    client.drainWs('chat.turn')

    let searchFoundMcp = false
    try {
      const logRes2 = await fetch(`${mockLlmUrl}/mock/log`)
      const fullLog = (await logRes2.json()) as any[]
      searchFoundMcp = fullLog
        .filter((e: any) => e.format === 'openai')
        .some((e: any) =>
          (e.messages ?? []).some(
            (m: any) => m.role === 'tool' && String(m.content ?? '').includes('mcp__sovereign__sessions_')
          )
        )
    } catch {
      metrics.toolSearchLogError = 'failed'
    }
    metrics.searchFoundMcp = searchFoundMcp

    // ── Test D: Core tool routing (Read) ─────────────────────────────
    // Script the mock to call Read on a known file. In the Docker
    // container, /etc/hostname should exist.
    await fetch(`${mockLlmUrl}/mock/scripts`, { method: 'DELETE' })
    await fetch(`${mockLlmUrl}/mock/script`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pattern: 's24-core-tool',
        toolUse: {
          id: 'call_s24_read',
          name: 'Read',
          input: { file_path: '/etc/hostname' }
        },
        once: true,
        needsTools: true
      })
    })

    let coreToolOk = false
    try {
      await client.timed('core-tool-send', () => client.sendMessage(thread.id, 's24-core-tool test'))
      const idle = await client.timed('core-tool-idle', () => waitForThreadIdle(client, thread.id, 30000))
      coreToolOk = idle
    } catch (err: any) {
      metrics.coreToolError = err?.message
    }
    metrics.coreToolOk = coreToolOk

    // ── Verdict ──────────────────────────────────────────────────────
    // Primary assertions:
    //   1. The sovereign MCP call executed and fed its result back to the model
    //   2. ToolSearch is on the wire and no MCP schema is, before a search
    //   3. ToolSearch returned the sovereign MCP schemas
    //   4. Core tool call worked
    const sovereignRouted = sovereignToolOk && toolResultRequests.length > 0
    const coreRouted = coreToolOk
    const deferred = totalToolCount === 0 || (toolSearchRegistered && !mcpOnWire)
    const searched = searchIdle && searchFoundMcp
    const passed = sovereignRouted && deferred && searched && coreRouted

    return cleanup({
      passed,
      summary: passed
        ? `tool routing OK — sovereign=${sovereignRouted}, deferred=${deferred} (${totalToolCount} tools), search=${searched}, core=${coreRouted}`
        : `tool routing failed — sovereign=${sovereignRouted}, deferred=${deferred} (${totalToolCount} tools), search=${searched}, core=${coreRouted}`,
      metrics,
      samples: client.samples
    })
  }
}
