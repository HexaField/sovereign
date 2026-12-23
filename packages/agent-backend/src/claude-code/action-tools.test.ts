import { describe, expect, it, vi } from 'vitest'
import { ACTION_TOOLS, type ActionMcpDeps } from './action-tools.js'
import { createSovereignMcpServer, type SovereignToolDeps } from './mcp-server.js'

const THREAD = 'thread-a'

function deps(session: string | undefined, actions?: ActionMcpDeps): SovereignToolDeps {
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
    ...(actions ? { actions } : {})
  } as unknown as SovereignToolDeps
}

function tools(d: SovereignToolDeps): Record<string, any> {
  return (createSovereignMcpServer(d) as any).instance?._registeredTools ?? {}
}

const LISTED = [
  { id: 'forge-action://acme/2', what: 'Renew domain', threadId: 'thread-b', group: 'Ops', status: 'open' },
  { id: 'forge-action://acme/1', what: 'Rotate key', threadId: THREAD, status: 'open' }
]

const bound = () => ({
  list: vi.fn(async () => LISTED as any),
  open: vi.fn(async (input: any) => ({ id: 'forge-action://acme/1', membrane: input.membrane ?? 'acme', ...input })),
  update: vi.fn(async (input: any) => ({ ...input, status: 'open' }) as any),
  done: vi.fn(async (id: string, status: string, note?: string) => ({ id, status, note }) as any)
})

const call = (t: Record<string, any>, name: string, args: Record<string, unknown>) =>
  (t[name].handler ?? t[name].callback)(t[name].inputSchema.parse(args), {})

describe('action MCP tools', () => {
  it('are registered in every thread once bound, and never for subagents', () => {
    expect(Object.keys(tools(deps(THREAD, bound())))).toEqual(expect.arrayContaining([...ACTION_TOOLS]))
    expect(Object.keys(tools(deps(`agent:main:thread:${THREAD}`, bound())))).toContain('action_open')
    for (const name of ACTION_TOOLS) {
      expect(Object.keys(tools(deps(THREAD, {})))).not.toContain(name)
      expect(Object.keys(tools(deps(THREAD)))).not.toContain(name)
      expect(Object.keys(tools(deps(undefined, bound())))).not.toContain(name)
    }
    const sub = createSovereignMcpServer(deps(THREAD, bound()), { include: ['browser_open'] }) as any
    expect(Object.keys(sub.instance._registeredTools)).toEqual(['browser_open'])
  })

  it('action_open defaults the thread to the caller, leaves the membrane to the server, and returns the action', async () => {
    const d = bound()
    const t = tools(deps(`agent:main:thread:${THREAD}`, d))
    const res = await call(t, 'action_open', { what: 'Rotate key', why: 'Expires Friday', how: 'Run the script' })
    expect(d.open).toHaveBeenCalledWith({
      what: 'Rotate key',
      why: 'Expires Friday',
      how: 'Run the script',
      threadId: THREAD,
      createdBy: THREAD
    })
    expect(JSON.parse(res.content[0].text)).toMatchObject({ id: 'forge-action://acme/1', what: 'Rotate key' })

    await call(t, 'action_open', {
      what: 'Renew domain',
      why: 'Lapses',
      how: 'Pay',
      source: { kind: 'plan', ref: 'plans/ops.md', label: 'Ops plan' },
      group: 'Ops',
      threadId: 'thread-b',
      membrane: 'beta'
    })
    expect(d.open).toHaveBeenLastCalledWith({
      what: 'Renew domain',
      why: 'Lapses',
      how: 'Pay',
      source: { kind: 'plan', ref: 'plans/ops.md', label: 'Ops plan' },
      group: 'Ops',
      threadId: 'thread-b',
      membrane: 'beta',
      createdBy: THREAD
    })
  })

  it('action_open requires what, why and how, with content', () => {
    const schema = tools(deps(THREAD, bound())).action_open.inputSchema
    expect(schema.safeParse({ what: 'w', why: 'y', how: 'h' }).success).toBe(true)
    expect(schema.safeParse({ what: 'w', why: 'y' }).success).toBe(false)
    expect(schema.safeParse({ what: 'w', how: 'h' }).success).toBe(false)
    expect(schema.safeParse({ why: 'y', how: 'h' }).success).toBe(false)
    expect(schema.safeParse({ what: 'w', why: '  ', how: 'h' }).success).toBe(false)
    expect(schema.safeParse({ what: 'w', why: 'y', how: '' }).success).toBe(false)
    expect(schema.safeParse({ what: ' ', why: 'y', how: 'h' }).success).toBe(false)
    expect(schema.safeParse({ what: 'w', why: 'y', how: 'h', source: { kind: 'chat', ref: 'x' } }).success).toBe(false)
  })

  it('action_list lists open actions of the calling thread’s membrane, filtered by thread and group', async () => {
    const d = bound()
    const t = tools(deps(THREAD, d))
    const ids = async (args: Record<string, unknown>) =>
      JSON.parse((await call(t, 'action_list', args)).content[0].text).map((a: { id: string }) => a.id)
    expect(await ids({})).toEqual(['forge-action://acme/2', 'forge-action://acme/1'])
    expect(d.list).toHaveBeenLastCalledWith({ status: 'open', calledBy: THREAD })
    expect(await ids({ threadId: THREAD })).toEqual(['forge-action://acme/1'])
    expect(await ids({ group: 'Ops' })).toEqual(['forge-action://acme/2'])
    await ids({ status: 'all', membrane: ' beta ' })
    expect(d.list).toHaveBeenLastCalledWith({ status: 'all', membrane: 'beta', calledBy: THREAD })
    expect(t.action_list.inputSchema.safeParse({ status: 'closed' }).success).toBe(false)
  })

  it('action_update sends only the fields given, and needs at least one', async () => {
    const d = bound()
    const t = tools(deps(THREAD, d))
    const res = await call(t, 'action_update', { id: 'forge-action://acme/1', why: 'New why', how: 'New how' })
    expect(d.update).toHaveBeenCalledWith({ id: 'forge-action://acme/1', why: 'New why', how: 'New how' })
    expect(JSON.parse(res.content[0].text)).toMatchObject({ why: 'New why' })
    await expect(call(t, 'action_update', { id: 'forge-action://acme/1' })).rejects.toThrow(/at least one field/)
    expect(t.action_update.inputSchema.safeParse({ why: 'x' }).success).toBe(false)
    expect(t.action_update.inputSchema.safeParse({ id: 'a', why: '' }).success).toBe(false)
  })

  it('action_done records done by default, or dropped, with a note', async () => {
    const d = bound()
    const t = tools(deps(THREAD, d))
    await call(t, 'action_done', { id: 'forge-action://acme/1' })
    expect(d.done).toHaveBeenLastCalledWith('forge-action://acme/1', 'done', undefined)
    const res = await call(t, 'action_done', { id: 'forge-action://acme/1', status: 'dropped', note: ' Not needed ' })
    expect(d.done).toHaveBeenLastCalledWith('forge-action://acme/1', 'dropped', 'Not needed')
    expect(JSON.parse(res.content[0].text)).toMatchObject({ status: 'dropped' })
    expect(t.action_done.inputSchema.safeParse({ id: 'a', status: 'open' }).success).toBe(false)
  })

  it('tell agents to fill all three fields with concrete content', () => {
    const t = tools(deps(THREAD, bound()))
    expect(t.action_open.description).toMatch(/ALL THREE fields must be filled with concrete content/)
    expect(t.action_open.description).toMatch(/`what`.*`why`.*`how`/)
    expect(t.action_update.description).toMatch(/question about the action/)
    expect(t.action_done.description).toMatch(/Sends no message/)
  })
})
