import { describe, expect, it, vi } from 'vitest'
import { GOAL_TOOLS, type GoalMcpDeps } from './goal-tools.js'
import { createSovereignMcpServer, type SovereignToolDeps } from './mcp-server.js'

const THREAD = 'thread-a'

function deps(session: string | undefined, goals?: GoalMcpDeps): SovereignToolDeps {
  const none = vi.fn()
  return {
    cron: { createUserMessageCron: none, list: none, remove: none },
    sessions: { list: none, send: none, history: none },
    agents: { list: none, spawn: none, stop: none },
    notifications: { send: none },
    planning: { createIssue: none, updateIssue: none },
    orgs: { list: () => [] },
    meetings: { list: none, read: none },
    browser: { open: none, act: none, close: none },
    currentSessionKey: () => session,
    ...(goals ? { goals } : {})
  } as unknown as SovereignToolDeps
}

const tools = (d: SovereignToolDeps): Record<string, any> =>
  (createSovereignMcpServer(d) as any).instance?._registeredTools ?? {}

const card = {
  id: 'goal://stream/a',
  title: 'Login',
  status: 'on_track',
  progressDone: 1,
  progressTotal: 2,
  progressBlocked: 0,
  basisHash: 'h1',
  parent: undefined,
  intentionSource: { kind: 'stream', ref: 'a' },
  intention: { text: 'Let people sign in.', source: { kind: 'stream', ref: 'a' }, at: '2026-10-01T00:00:00Z' },
  assessment: { stateLine: 'Half built.', stateText: 'long prose that the list leaves out' },
  behind: true
}
const bound = () => ({ list: vi.fn(async () => [card] as any) })
const call = (t: Record<string, any>, name: string, args: Record<string, unknown>) =>
  (t[name].handler ?? t[name].callback)(t[name].inputSchema.parse(args), {})

describe('goal MCP tools', () => {
  it('are registered once bound, and absent when goals are off or the session has no thread', () => {
    expect(Object.keys(tools(deps(THREAD, bound()))).filter((n) => n.startsWith('goal_'))).toEqual([...GOAL_TOOLS])
    expect(Object.keys(tools(deps(THREAD))).filter((n) => n.startsWith('goal_'))).toEqual([])
    expect(Object.keys(tools(deps(undefined, bound()))).filter((n) => n.startsWith('goal_'))).toEqual([])
  })

  it('goal_list returns each card: title, status, state line, numbers, intention text and Behind', async () => {
    const d = bound()
    const res = await call(tools(deps(THREAD, d)), 'goal_list', { membrane: 'acme' })
    expect(d.list).toHaveBeenCalledWith({ membrane: 'acme', calledBy: THREAD })
    expect(JSON.parse(res.content[0].text)).toEqual([
      {
        id: 'goal://stream/a',
        title: 'Login',
        status: 'on_track',
        stateLine: 'Half built.',
        progressDone: 1,
        progressTotal: 2,
        progressBlocked: 0,
        intention: 'Let people sign in.',
        behind: true
      }
    ])
  })

  it('goal_list leaves the membrane to the server when none is given', async () => {
    const d = bound()
    await call(tools(deps(THREAD, d)), 'goal_list', {})
    expect(d.list).toHaveBeenCalledWith({ calledBy: THREAD })
  })

  it('no goal tool takes an intention, a verdict, a pin or a target-concepts argument, and every one is read-only', () => {
    const all = tools(deps(THREAD, bound()))
    const goalTools = Object.entries(all).filter(([name]) => name.startsWith('goal_'))
    expect(goalTools.length).toBeGreaterThan(0)
    for (const [name, t] of goalTools) {
      const args = Object.keys(t.inputSchema.shape ?? {})
      expect(
        args.filter((a) => /intention|verdict|drift|pin|target|concept|status|text/i.test(a)),
        name
      ).toEqual([])
      expect(t.annotations?.readOnlyHint, `${name} must be read-only`).toBe(true)
      expect(name).not.toMatch(/pin|unpin|set|write|update|verdict|assess|refresh|seen/)
    }
    expect(goalTools.map(([n]) => n)).toEqual(['goal_list'])
  })
})
