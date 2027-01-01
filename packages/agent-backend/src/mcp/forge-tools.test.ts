import { describe, expect, it, vi } from 'vitest'
import { FORGE_TOOLS } from '@sovereign/core'
import type { ForgeMcpDeps } from './forge-tools.js'
import { createForgeMcpServer, createSovereignMcpServer, type SovereignToolDeps } from './mcp-server.js'

const RETHINK = 'rethink-thread'

function deps(thread: string, forge?: ForgeMcpDeps): SovereignToolDeps {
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
    currentSessionKey: () => thread,
    ...(forge ? { forge } : {})
  } as unknown as SovereignToolDeps
}

function tools(d: SovereignToolDeps): Record<string, { handler?: Function; callback?: Function }> {
  const cfg = createSovereignMcpServer(d) as any
  return cfg.instance?._registeredTools ?? {}
}

describe('forge rethink MCP tools', () => {
  const forge = (): ForgeMcpDeps & { call: ReturnType<typeof vi.fn> } => ({
    membraneOf: (id) => (id === RETHINK ? 'acme' : undefined),
    call: vi.fn(async (_t: string, name: string) =>
      name === 'forge_dispatch' ? { refused: 'job limit: 6 dispatches per run' } : { ok: true }
    )
  })

  it('are registered only in a forge-rethink thread, and only once bound', () => {
    expect(Object.keys(tools(deps(RETHINK, forge())))).toEqual(expect.arrayContaining([...FORGE_TOOLS]))
    expect(Object.keys(tools(deps(`agent:main:thread:${RETHINK}`, forge())))).toContain('forge_note')
    for (const absent of FORGE_TOOLS) {
      expect(Object.keys(tools(deps('other-thread', forge())))).not.toContain(absent)
      expect(Object.keys(tools(deps(RETHINK, {})))).not.toContain(absent)
      expect(Object.keys(tools(deps(RETHINK)))).not.toContain(absent)
    }
  })

  it('the forge MCP server (a Devin rethink session) holds the forge tools and nothing else, only for a rethink thread', () => {
    const names = (thread: string) =>
      Object.keys((createForgeMcpServer(deps(thread, forge())) as any).instance._registeredTools).sort()
    expect(names(RETHINK)).toEqual([...FORGE_TOOLS].sort())
    expect(names('other-thread')).toEqual([])
  })

  it('stay out of the subagent tool set', () => {
    const cfg = createSovereignMcpServer(deps(RETHINK, forge()), { include: ['browser_open'] }) as any
    expect(Object.keys(cfg.instance._registeredTools)).toEqual(['browser_open'])
  })

  it('pass the calling thread and arguments to the runner and return its answer', async () => {
    const f = forge()
    const t = tools(deps(RETHINK, f))
    const run = (name: string, args: Record<string, unknown>) => (t[name].handler ?? t[name].callback)!(args, {})
    const args = { membrane: 'acme', from: 'a', to: 'b', reason: 'same bug', confidence: 0.8 }
    const res = await run('forge_relate', args)
    expect(f.call).toHaveBeenCalledWith(RETHINK, 'forge_relate', args)
    expect(JSON.parse(res.content[0].text)).toEqual({ ok: true })
    const refused = await run('forge_dispatch', { membrane: 'acme', nodeId: 'a', prompt: 'rebase' })
    expect(JSON.parse(refused.content[0].text)).toEqual({ refused: 'job limit: 6 dispatches per run' })
    const dep = { membrane: 'acme', from: 'a', to: 'task://s', reason: 'needs it', remove: true }
    await run('forge_depend', dep)
    expect(f.call).toHaveBeenCalledWith(RETHINK, 'forge_depend', dep)
    const cat = { membrane: 'acme', nodeId: 'a', category: 'future', reason: 'moves the parser into a library' }
    await run('forge_categorize', cat)
    expect(f.call).toHaveBeenCalledWith(RETHINK, 'forge_categorize', cat)
  })

  it('forge_place takes a page or none, a label, a milestone and a required reason', async () => {
    const f = forge()
    const t = tools(deps(RETHINK, f)) as any
    const schema = t.forge_place.inputSchema
    const ok = (v: object) => schema.safeParse({ membrane: 'acme', nodeId: 'a', reason: 'r', ...v }).success
    expect(ok({ concept: { repo: 'acme-labs/widget', page: 'gears.md' }, label: 'Gears', milestone: 'beta' })).toBe(
      true
    )
    expect(ok({ concept: { none: true } })).toBe(true)
    expect(ok({ concept: { none: false } })).toBe(false)
    expect(ok({ concept: 'gears.md' })).toBe(false)
    expect(schema.safeParse({ membrane: 'acme', nodeId: 'a', label: 'x' }).success).toBe(false)
    const args = { membrane: 'acme', nodeId: 'a', milestone: 'beta', reason: 'needed for the beta' }
    await (t.forge_place.handler ?? t.forge_place.callback)(args, {})
    expect(f.call).toHaveBeenCalledWith(RETHINK, 'forge_place', args)
  })

  it('forge_categorize takes only the four categories and says what "future" means', () => {
    const t = tools(deps(RETHINK, forge())) as any
    const def = t.forge_categorize
    expect(def.description).toContain('tech debt and enabling work')
    expect(def.description).toContain('never "later"')
    const schema = def.inputSchema
    expect(schema.safeParse({ membrane: 'acme', nodeId: 'a', category: 'bug', reason: 'r' }).success).toBe(true)
    expect(schema.safeParse({ membrane: 'acme', nodeId: 'a', category: 'later', reason: 'r' }).success).toBe(false)
  })
})
