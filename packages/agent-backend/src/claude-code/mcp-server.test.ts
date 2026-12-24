import { describe, it, expect, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createSovereignMcpServer, SUBAGENT_SOVEREIGN_TOOLS, type SovereignToolDeps } from './mcp-server.js'

/**
 * Tests for the Sovereign MCP server wiring. We bypass the SDK transport
 * and invoke handlers directly via the McpServer instance's internal
 * registered-tools map.
 */

function makeDeps(overrides: Partial<SovereignToolDeps> = {}): SovereignToolDeps {
  return {
    cron: {
      createUserMessageCron: vi.fn().mockResolvedValue({ id: 'cron-1', schedule: 'cron(* * * * *)' }),
      list: vi.fn().mockResolvedValue([{ id: 'cron-1', sessionKey: 'agent:main:thread:t1' }]),
      remove: vi.fn().mockResolvedValue(undefined)
    },
    sessions: {
      list: vi.fn().mockResolvedValue([{ key: 'agent:main:thread:t1', label: 't1', kind: 'thread' }]),
      send: vi.fn().mockResolvedValue(undefined),
      history: vi.fn().mockResolvedValue([{ role: 'user', content: 'hi' }])
    },
    agents: {
      list: vi.fn().mockResolvedValue([{ sessionKey: 'sub-1', label: 'explore', status: 'idle' }]),
      spawn: vi.fn().mockResolvedValue({ sessionKey: 'abc' }),
      stop: vi.fn().mockResolvedValue(undefined)
    },
    notifications: { send: vi.fn().mockReturnValue({ id: 'n-1' }) },
    planning: {
      createIssue: vi.fn().mockResolvedValue({ id: 'i-1', orgId: 'o', projectId: 'p', title: 'T' }),
      updateIssue: vi.fn().mockResolvedValue({ id: 'i-1', orgId: 'o', projectId: 'p', title: 'T', state: 'closed' })
    },
    orgs: { list: vi.fn().mockReturnValue([{ id: '_global', name: 'Global', path: '/tmp' }]) },
    meetings: {
      list: vi.fn().mockResolvedValue([{ id: 'm-1', title: 'Standup', createdAt: '2026-01-01' }]),
      read: vi.fn().mockResolvedValue({ id: 'm-1', title: 'Standup', transcript: 'hello', summary: 'quick sync' })
    },
    browser: {
      open: vi.fn().mockResolvedValue({ sessionId: 'b-1', url: 'https://x', title: 'X', summary: 'Page loaded' }),
      act: vi.fn().mockResolvedValue({ message: 'clicked', url: 'https://x', title: 'X' }),
      close: vi.fn().mockResolvedValue(undefined)
    },
    currentSessionKey: () => 'agent:main:thread:t1',
    ...overrides
  }
}

/** Extract registered tool handlers from the MCP server instance. */
function getTools(deps: SovereignToolDeps): Record<string, { callback: Function }> {
  const cfg = createSovereignMcpServer(deps) as any
  return cfg.instance?._registeredTools ?? cfg.instance?.registeredTools ?? {}
}

function invoke(tools: Record<string, any>, name: string, args: Record<string, unknown> = {}) {
  const handler = tools[name]?.callback ?? tools[name]?.handler
  if (typeof handler !== 'function') {
    throw new Error(`handler "${name}" not found on MCP server instance`)
  }
  return handler(args, {})
}

/** Parse the JSON text from the first content block of a tool result. */
function parseResult(result: { content: Array<{ type: string; text: string }> }): unknown {
  return JSON.parse(result.content[0].text)
}

describe('claude-code/mcp-server', () => {
  it('creates an MCP server config with the expected name', () => {
    const cfg = createSovereignMcpServer(makeDeps())
    expect(cfg.type).toBe('sdk')
    expect(cfg.name).toBe('sovereign')
  })

  it('exposes all required tool names', () => {
    const cfg = createSovereignMcpServer(makeDeps()) as any
    const tools = cfg.instance?._registeredTools ?? cfg.instance?.registeredTools ?? cfg.instance?.tools
    expect(cfg.instance).toBeDefined()
    if (tools) {
      const names = Object.keys(tools)
      for (const expected of [
        'cron_create',
        'cron_list',
        'cron_delete',
        'sessions_list',
        'sessions_send',
        'sessions_history',
        'browser_open',
        'browser_act',
        'browser_close',
        'agents_spawn',
        'agents_stop',
        'agents_list',
        'notifications_send',
        'create_issue',
        'update_planning_node',
        'list_orgs',
        'read_meeting'
      ]) {
        expect(names, `missing tool: ${expected}`).toContain(expected)
      }
    }
  })

  // ── cron ────────────────────────────────────────────────────────────────

  describe('cron_create', () => {
    it('derives threadKey from the calling session', async () => {
      const createSpy = vi.fn().mockResolvedValue({ id: 'cron-x', schedule: 'every 60s' })
      const deps = makeDeps({
        cron: { createUserMessageCron: createSpy, list: vi.fn(), remove: vi.fn() } as any,
        currentSessionKey: () => 'agent:main:thread:neural-nets'
      })
      const tools = getTools(deps)
      const result = await invoke(tools, 'cron_create', {
        when: { kind: 'interval', everyMs: 60000 },
        prompt: 'tick'
      })
      expect(createSpy).toHaveBeenCalledTimes(1)
      expect(createSpy.mock.calls[0][0].threadKey).toBe('neural-nets')
      const parsed = parseResult(result) as any
      expect(parsed.threadKey).toBe('neural-nets')
      expect(parsed.id).toBe('cron-x')
    })

    it('strips agent:main:main → main', async () => {
      const createSpy = vi.fn().mockResolvedValue({ id: 'cron-z', schedule: 'once' })
      const deps = makeDeps({
        cron: { createUserMessageCron: createSpy, list: vi.fn(), remove: vi.fn() } as any,
        currentSessionKey: () => 'agent:main:main'
      })
      const tools = getTools(deps)
      await invoke(tools, 'cron_create', {
        when: { kind: 'interval', everyMs: 60000 },
        prompt: 'tick'
      })
      expect(createSpy.mock.calls[0][0].threadKey).toBe('main')
    })

    it('throws when no calling session', async () => {
      const deps = makeDeps({ currentSessionKey: () => undefined })
      const tools = getTools(deps)
      await expect(
        invoke(tools, 'cron_create', { when: { kind: 'interval', everyMs: 60000 }, prompt: 'tick' })
      ).rejects.toThrow(/no calling session/)
    })

    it('rejects kind=cron without expr', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await expect(invoke(tools, 'cron_create', { when: { kind: 'cron' }, prompt: 'tick' })).rejects.toThrow(
        /kind=cron requires expr/
      )
    })

    it('rejects kind=interval without everyMs', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await expect(invoke(tools, 'cron_create', { when: { kind: 'interval' }, prompt: 'tick' })).rejects.toThrow(
        /kind=interval requires everyMs/
      )
    })

    it('rejects kind=oneshot without at', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await expect(invoke(tools, 'cron_create', { when: { kind: 'oneshot' }, prompt: 'tick' })).rejects.toThrow(
        /kind=oneshot requires at/
      )
    })

    it('passes label through to the cron service', async () => {
      const createSpy = vi.fn().mockResolvedValue({ id: 'cron-l', schedule: 'once' })
      const deps = makeDeps({
        cron: { createUserMessageCron: createSpy, list: vi.fn(), remove: vi.fn() } as any
      })
      const tools = getTools(deps)
      await invoke(tools, 'cron_create', {
        when: { kind: 'oneshot', at: '2099-01-01T00:00:00Z' },
        prompt: 'check',
        label: 'my-check'
      })
      expect(createSpy.mock.calls[0][0].label).toBe('my-check')
    })
  })

  describe('pr_watch', () => {
    function prDeps() {
      const prWatch = {
        watch: vi.fn().mockResolvedValue({ watch: { id: 'w-1' } }),
        list: vi.fn().mockReturnValue([{ id: 'w-1' }]),
        unwatch: vi.fn().mockReturnValue(true)
      }
      return {
        prWatch,
        tools: getTools(makeDeps({ prWatch, currentSessionKey: () => 'agent:main:thread:neural-nets' }))
      }
    }
    /** The tool's input schema, as the MCP transport validates a call against it. */
    const parse = (tools: Record<string, any>, args: Record<string, unknown>) => {
      const schema = tools.pr_watch.inputSchema
      return schema.safeParse(args).success as boolean
    }

    it('watches a PR for the calling thread with the events asked for', async () => {
      const { prWatch, tools } = prDeps()
      await invoke(tools, 'pr_watch', {
        repo: 'coasys/ad4m',
        pr: 1193,
        events: ['ci_passed'],
        checks: ['integration-tests-js'],
        label: 'merge after green'
      })
      expect(prWatch.watch).toHaveBeenCalledWith(
        expect.objectContaining({
          threadKey: 'neural-nets',
          repo: 'coasys/ad4m',
          target: { kind: 'pr', number: 1193 },
          events: ['ci_passed'],
          checks: ['integration-tests-js'],
          label: 'merge after green'
        })
      )
    })

    it('has no default events: a call without them is refused', async () => {
      const { prWatch, tools } = prDeps()
      expect(parse(tools, { repo: 'o/r', pr: 1 })).toBe(false)
      await expect(invoke(tools, 'pr_watch', { repo: 'o/r', pr: 1 })).rejects.toThrow(/events is required/)
      expect(prWatch.watch).not.toHaveBeenCalled()
    })

    it('passes the events through, without duplicates', async () => {
      const { prWatch, tools } = prDeps()
      await invoke(tools, 'pr_watch', { repo: 'o/r', pr: 7, events: ['ci', 'comments', 'reviews', 'comments'] })
      expect(prWatch.watch.mock.calls[0][0].events).toEqual(['ci', 'comments', 'reviews'])
    })

    it('needs exactly one of pr, branch, sha', async () => {
      const { prWatch, tools } = prDeps()
      await expect(invoke(tools, 'pr_watch', { repo: 'o/r', events: ['ci'] })).rejects.toThrow(/exactly one/)
      await expect(invoke(tools, 'pr_watch', { repo: 'o/r', pr: 1, sha: 'abc', events: ['ci'] })).rejects.toThrow(
        /exactly one/
      )
      await invoke(tools, 'pr_watch', { repo: 'o/r', branch: 'dev', events: ['ci_failed'] })
      expect(prWatch.watch.mock.calls[0][0].target).toEqual({ kind: 'branch', name: 'dev' })
    })

    it('refuses comments, reviews or state on a branch or sha, and a long ci-only timeout', async () => {
      const { prWatch, tools } = prDeps()
      await expect(invoke(tools, 'pr_watch', { repo: 'o/r', branch: 'dev', events: ['comments'] })).rejects.toThrow(
        /need a pr/
      )
      await expect(invoke(tools, 'pr_watch', { repo: 'o/r', sha: 'abcdef1', events: ['ci', 'state'] })).rejects.toThrow(
        /need a pr/
      )
      await expect(
        invoke(tools, 'pr_watch', { repo: 'o/r', branch: 'dev', events: ['ci_passed', 'bot_comments'] })
      ).rejects.toThrow(/need a pr/)
      await expect(
        invoke(tools, 'pr_watch', { repo: 'o/r', pr: 1, events: ['ci_failed', 'ci_passed'], timeoutMinutes: 3000 })
      ).rejects.toThrow(/at most 2880/)
      await invoke(tools, 'pr_watch', { repo: 'o/r', pr: 1, events: ['reviews'], timeoutMinutes: 20160 })
      expect(prWatch.watch).toHaveBeenCalledTimes(1)
    })

    it('validates the input schema: known events only, at least one, timeout up to 14 days', () => {
      const { tools } = prDeps()
      const fine = ['ci_failed', 'ci_passed', 'changes_requested', 'approved', 'comments', 'bot_comments', 'state']
      expect(parse(tools, { repo: 'o/r', pr: 1, events: fine })).toBe(true)
      expect(parse(tools, { repo: 'o/r', pr: 1, events: ['ci', 'reviews'] })).toBe(true)
      expect(parse(tools, { repo: 'o/r', pr: 1, events: ['pushes'] })).toBe(false)
      expect(parse(tools, { repo: 'o/r', pr: 1, events: [] })).toBe(false)
      expect(parse(tools, { repo: 'o/r', pr: 1, events: ['ci'], timeoutMinutes: 20160 })).toBe(true)
      expect(parse(tools, { repo: 'o/r', pr: 1, events: ['ci'], timeoutMinutes: 20161 })).toBe(false)
      expect(parse(tools, { repo: 'o/r', pr: 0, events: ['ci'] })).toBe(false)
    })

    it('describes the opt-in kinds, aliases, trust, own login, batching and lifetimes; no after-push habit', () => {
      const { tools } = prDeps()
      const d: string = (tools.pr_watch as unknown as { description: string }).description
      for (const s of [
        'Ask only for the events that change your next step',
        'name that step in label',
        'There is no default',
        'A watch with only CI kinds ends after the result',
        '- ci_failed:',
        '- ci_passed:',
        '- changes_requested:',
        '- approved:',
        '- comments:',
        '- bot_comments:',
        '- state:',
        'ci = ci_failed + ci_passed',
        '(untrusted), not read',
        'own GitHub login',
        '60 s',
        '5 minutes',
        '14 days'
      ])
        expect(d).toContain(s)
      expect(d).not.toContain('After pushing a PR')
      expect(d).not.toContain('default ["ci"]')
    })

    it('lists the calling thread by default, every thread with all=true, and unwatches', async () => {
      const { prWatch, tools } = prDeps()
      await invoke(tools, 'pr_watch_list', {})
      await invoke(tools, 'pr_watch_list', { all: true })
      expect(prWatch.list.mock.calls).toEqual([['neural-nets'], [undefined]])
      await invoke(tools, 'pr_unwatch', { id: 'w-1' })
      expect(prWatch.unwatch).toHaveBeenCalledWith('w-1')
    })

    it('registers no pr_* tools until the watcher is bound, and no ci_* tools at all', () => {
      expect(Object.keys(getTools(makeDeps({ prWatch: {} }))).filter((n) => n.startsWith('pr_'))).toEqual([])
      const bound = Object.keys(prDeps().tools)
      expect(bound.filter((n) => n.startsWith('pr_')).sort()).toEqual(['pr_unwatch', 'pr_watch', 'pr_watch_list'])
      expect(bound.filter((n) => n.startsWith('ci_'))).toEqual([])
    })
  })

  describe('cron_list', () => {
    it('returns all crons when no threadKey filter', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'cron_list', {})
      const parsed = parseResult(result) as any
      expect(parsed.crons).toHaveLength(1)
      expect(deps.cron.list).toHaveBeenCalledWith(true)
    })

    it('filters by threadKey', async () => {
      const listSpy = vi.fn().mockResolvedValue([
        { id: 'c1', threadKey: 'neural-nets' },
        { id: 'c2', threadKey: 'experiments' }
      ])
      const deps = makeDeps({ cron: { createUserMessageCron: vi.fn(), list: listSpy, remove: vi.fn() } as any })
      const tools = getTools(deps)
      const result = await invoke(tools, 'cron_list', { threadKey: 'neural-nets' })
      const parsed = parseResult(result) as any
      expect(parsed.crons).toHaveLength(1)
      expect(parsed.crons[0].id).toBe('c1')
    })

    it('does not match a legacy compound key to a bare thread key', async () => {
      const listSpy = vi.fn().mockResolvedValue([{ id: 'c1', threadKey: 'agent:main:thread:neural-nets' }])
      const deps = makeDeps({ cron: { createUserMessageCron: vi.fn(), list: listSpy, remove: vi.fn() } as any })
      const tools = getTools(deps)
      const result = await invoke(tools, 'cron_list', { threadKey: 'neural-nets' })
      expect((parseResult(result) as any).crons).toHaveLength(0)
    })
  })

  describe('cron_delete', () => {
    it('calls deps.cron.remove and confirms', async () => {
      const removeSpy = vi.fn().mockResolvedValue(undefined)
      const deps = makeDeps({ cron: { createUserMessageCron: vi.fn(), list: vi.fn(), remove: removeSpy } as any })
      const tools = getTools(deps)
      const result = await invoke(tools, 'cron_delete', { id: 'cron-42' })
      expect(removeSpy).toHaveBeenCalledWith('cron-42')
      expect(result.content[0].text).toContain('cron-42')
    })
  })

  // ── sessions ────────────────────────────────────────────────────────────

  describe('sessions_list', () => {
    it('returns sessions without filter', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'sessions_list', {})
      const parsed = parseResult(result) as any
      expect(parsed.sessions).toHaveLength(1)
      expect(parsed.sessions[0].key).toBe('agent:main:thread:t1')
      expect(deps.sessions.list).toHaveBeenCalledWith(undefined)
    })

    it('passes backendKind filter to deps', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await invoke(tools, 'sessions_list', { backendKind: 'local-llm' })
      expect(deps.sessions.list).toHaveBeenCalledWith({ backendKind: 'local-llm' })
    })
  })

  describe('sessions_send', () => {
    it('calls deps.sessions.send and confirms delivery', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'sessions_send', { sessionKey: 'target-thread', text: 'hello there' })
      expect(deps.sessions.send).toHaveBeenCalledWith('target-thread', 'hello there')
      expect(result.content[0].text).toContain('target-thread')
    })
  })

  describe('thread_create', () => {
    const threads = () => ({
      create: vi.fn().mockResolvedValue({ id: 'new-1', label: 'Child', membraneId: 'coasys' })
    })

    it('passes label, membrane and prompt with the caller and returns id, label and membrane', async () => {
      const deps = makeDeps({ threads: threads() })
      const tools = getTools(deps)
      const result = await invoke(tools, 'thread_create', { label: 'Child', membrane: 'coasys', prompt: 'go' })
      expect(deps.threads!.create).toHaveBeenCalledWith({
        label: 'Child',
        membrane: 'coasys',
        prompt: 'go',
        calledBy: 't1'
      })
      expect(parseResult(result)).toEqual({ id: 'new-1', label: 'Child', membrane: 'coasys' })
    })

    it('leaves membrane and prompt undefined for the dep to default', async () => {
      const deps = makeDeps({ threads: threads() })
      await invoke(getTools(deps), 'thread_create', { label: 'Child' })
      expect(deps.threads!.create).toHaveBeenCalledWith({
        label: 'Child',
        membrane: undefined,
        prompt: undefined,
        calledBy: 't1'
      })
    })

    it('requires a label', () => {
      const tool = getTools(makeDeps({ threads: threads() })).thread_create as any
      expect(tool.inputSchema.safeParse({}).success).toBe(false)
      expect(tool.inputSchema.safeParse({ label: '' }).success).toBe(false)
      expect(tool.inputSchema.safeParse({ label: 'x' }).success).toBe(true)
    })

    it('returns the error of a failed create', async () => {
      const deps = makeDeps({ threads: { create: vi.fn().mockRejectedValue(new Error('no such membrane')) } })
      const result = await invoke(getTools(deps), 'thread_create', { label: 'x' })
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toContain('no such membrane')
    })

    it('is registered for threads when bound, not unbound, and never for subagents', () => {
      expect(getTools(makeDeps({ threads: threads() }))).toHaveProperty('thread_create')
      expect(getTools(makeDeps())).not.toHaveProperty('thread_create')
      expect(SUBAGENT_SOVEREIGN_TOOLS).not.toContain('thread_create')
      const sub = createSovereignMcpServer(makeDeps({ threads: threads() }), {
        include: SUBAGENT_SOVEREIGN_TOOLS
      }) as any
      expect(Object.keys(sub.instance._registeredTools)).not.toContain('thread_create')
    })
  })

  describe('sessions_history', () => {
    it('returns turns with default limit of 20', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'sessions_history', { sessionKey: 'some-thread' })
      expect(deps.sessions.history).toHaveBeenCalledWith('some-thread', 20)
      const parsed = parseResult(result) as any
      expect(parsed.turns).toHaveLength(1)
    })

    it('respects explicit limit', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await invoke(tools, 'sessions_history', { sessionKey: 'some-thread', limit: 5 })
      expect(deps.sessions.history).toHaveBeenCalledWith('some-thread', 5)
    })
  })

  // ── browser ─────────────────────────────────────────────────────────────

  describe('browser_open', () => {
    it('calls deps.browser.open and returns sessionId + summary', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'browser_open', { url: 'https://example.com' })
      expect(deps.browser.open).toHaveBeenCalledWith({
        url: 'https://example.com',
        headed: undefined,
        viewport: undefined,
        sessionId: undefined
      })
      const parsed = parseResult(result) as any
      expect(parsed.sessionId).toBe('b-1')
      expect(parsed.summary).toBe('Page loaded')
    })

    it('passes viewport and headed options', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await invoke(tools, 'browser_open', {
        url: 'https://example.com',
        headed: true,
        viewport: { width: 1280, height: 720 }
      })
      expect(deps.browser.open).toHaveBeenCalledWith({
        url: 'https://example.com',
        headed: true,
        viewport: { width: 1280, height: 720 },
        sessionId: undefined
      })
    })

    it('passes gpu and deviceScaleFactor', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await invoke(tools, 'browser_open', { url: 'https://example.com', gpu: true, deviceScaleFactor: 2 })
      expect(deps.browser.open).toHaveBeenCalledWith(expect.objectContaining({ gpu: true, deviceScaleFactor: 2 }))
    })

    it('aborts the open signal when the client times out the call', async () => {
      let signal: AbortSignal | undefined
      const open = vi.fn((opts: { signal?: AbortSignal }) => {
        signal = opts.signal
        return new Promise<never>(() => {})
      })
      const deps = makeDeps({ browser: { open, act: vi.fn(), close: vi.fn() } })
      const { instance } = createSovereignMcpServer(deps, { include: ['browser_open'] })
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test', version: '1.0.0' })
      await instance.connect(serverSide)
      await client.connect(clientSide)
      const call = client.callTool({ name: 'browser_open', arguments: { url: 'https://example.com' } }, undefined, {
        timeout: 50
      })
      await expect(call).rejects.toThrow(/timed out/i)
      await vi.waitFor(() => expect(signal?.aborted).toBe(true))
      await client.close()
    })

    it('reuses an existing session when sessionId provided', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await invoke(tools, 'browser_open', { url: 'https://example.com', sessionId: 'existing-session' })
      expect(deps.browser.open).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'existing-session' }))
    })
  })

  describe('browser_act', () => {
    it('calls deps.browser.act and returns text summary', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'browser_act', {
        sessionId: 'b-1',
        action: { kind: 'click', ref: 'r1' }
      })
      expect(deps.browser.act).toHaveBeenCalledWith('b-1', { kind: 'click', ref: 'r1' }, { signal: undefined })
      const textBlock = result.content.find((c: any) => c.type === 'text')
      const parsed = JSON.parse(textBlock.text)
      expect(parsed.message).toBe('clicked')
    })

    it('accepts the metrics and trace kinds, and aborts the act signal when the client times out', async () => {
      let signal: AbortSignal | undefined
      const act = vi.fn((_id: string, action: { kind: string }, opts?: { signal?: AbortSignal }) => {
        signal = opts?.signal
        return action.kind === 'trace' ? new Promise<never>(() => {}) : Promise.resolve({ message: action.kind })
      })
      const deps = makeDeps({ browser: { open: vi.fn(), act, close: vi.fn() } })
      const { instance } = createSovereignMcpServer(deps, { include: ['browser_act'] })
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test', version: '1.0.0' })
      await instance.connect(serverSide)
      await client.connect(clientSide)
      const metrics = (await client.callTool({
        name: 'browser_act',
        arguments: { sessionId: 'b-1', action: { kind: 'metrics', op: 'start' } }
      })) as any
      expect(metrics.content[0].text).toContain('"message": "metrics"')
      for (const action of [
        { kind: 'input', steps: [{ type: 'pause', ms: 1 }] },
        { kind: 'emulate', touch: true },
        { kind: 'throttle', cpuRate: 4 }
      ]) {
        const reply = (await client.callTool({ name: 'browser_act', arguments: { sessionId: 'b-1', action } })) as any
        expect(reply.content[0].text).toContain(action.kind)
        // Every field of the action reaches the service.
        expect(act).toHaveBeenLastCalledWith('b-1', action, expect.anything())
      }
      const call = client.callTool(
        { name: 'browser_act', arguments: { sessionId: 'b-1', action: { kind: 'trace', op: 'stop' } } },
        undefined,
        { timeout: 50 }
      )
      await expect(call).rejects.toThrow(/timed out/i)
      await vi.waitFor(() => expect(signal?.aborted).toBe(true))
      await client.close()
    })

    it('returns image as separate content block when present', async () => {
      const deps = makeDeps({
        browser: {
          open: vi.fn().mockResolvedValue({ sessionId: 'b-1', url: 'x', title: 'X', summary: '' }),
          act: vi.fn().mockResolvedValue({
            message: 'screenshot taken',
            imageBase64: 'iVBORw0KGgo=',
            imageMime: 'image/png'
          }),
          close: vi.fn().mockResolvedValue(undefined)
        }
      })
      const tools = getTools(deps)
      const result = await invoke(tools, 'browser_act', {
        sessionId: 'b-1',
        action: { kind: 'screenshot' }
      })
      expect(result.content).toHaveLength(2)
      expect(result.content[0].type).toBe('text')
      expect(result.content[1].type).toBe('image')
      expect(result.content[1].data).toBe('iVBORw0KGgo=')
      expect(result.content[1].mimeType).toBe('image/png')
    })

    it('truncates long text responses at 4000 chars', async () => {
      const longText = 'x'.repeat(5000)
      const deps = makeDeps({
        browser: {
          open: vi.fn().mockResolvedValue({ sessionId: 'b-1', url: 'x', title: 'X', summary: '' }),
          act: vi.fn().mockResolvedValue({ message: 'extracted', text: longText }),
          close: vi.fn().mockResolvedValue(undefined)
        }
      })
      const tools = getTools(deps)
      const result = await invoke(tools, 'browser_act', {
        sessionId: 'b-1',
        action: { kind: 'extract' }
      })
      const parsed = JSON.parse(result.content[0].text)
      expect(parsed.text.length).toBeLessThan(5000)
      expect(parsed.text).toContain('…(truncated)')
    })

    it('omits image block when no image returned', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'browser_act', {
        sessionId: 'b-1',
        action: { kind: 'snapshot' }
      })
      expect(result.content).toHaveLength(1)
      expect(result.content[0].type).toBe('text')
    })
  })

  describe('browser_close', () => {
    it('calls deps.browser.close and confirms', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'browser_close', { sessionId: 'b-1' })
      expect(deps.browser.close).toHaveBeenCalledWith('b-1')
      expect(result.content[0].text).toContain('b-1')
    })
  })

  // ── agents ──────────────────────────────────────────────────────────────

  describe('agents_spawn', () => {
    it('spawns under the calling session with task, cwd and label', async () => {
      const deps = makeDeps()
      const result = await invoke(getTools(deps), 'agents_spawn', {
        task: 'fix the bug',
        cwd: '/repo',
        label: 'fix'
      })
      expect(deps.agents.spawn).toHaveBeenCalledWith('agent:main:thread:t1', {
        task: 'fix the bug',
        cwd: '/repo',
        label: 'fix'
      })
      expect((parseResult(result) as any).sessionKey).toBe('abc')
    })

    it('passes the harness and its model through', async () => {
      const deps = makeDeps()
      await invoke(getTools(deps), 'agents_spawn', {
        task: 'fix the bug',
        cwd: '/repo',
        harness: 'devin',
        model: 'swe-2-medium'
      })
      expect(deps.agents.spawn).toHaveBeenCalledWith('agent:main:thread:t1', {
        task: 'fix the bug',
        cwd: '/repo',
        harness: 'devin',
        model: 'swe-2-medium'
      })
    })

    it('lists the configured harness profiles in its description', () => {
      const deps = makeDeps()
      deps.agents.harnesses = () => [
        'claude: Claude Code, cloud, MCP yes',
        'pi: pi, model q, endpoint s (local), MCP no'
      ]
      const d: string = (getTools(deps).agents_spawn as unknown as { description: string }).description
      expect(d).toContain(
        'Harness profiles (`harness`):\n- claude: Claude Code, cloud, MCP yes\n- pi: pi, model q, endpoint s (local), MCP no'
      )
      expect(d).not.toMatch(/executor/)
    })

    it('throws without a calling session', async () => {
      const deps = makeDeps({ currentSessionKey: () => undefined })
      await expect(invoke(getTools(deps), 'agents_spawn', { task: 'x' })).rejects.toThrow(/no calling session/)
    })
  })

  describe('agents_stop', () => {
    it('stops the named subagent', async () => {
      const deps = makeDeps()
      await invoke(getTools(deps), 'agents_stop', { sessionKey: 'abc' })
      expect(deps.agents.stop).toHaveBeenCalledWith('abc')
    })
  })

  describe('agents_list', () => {
    it('returns all agents when no filter', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'agents_list', {})
      expect(deps.agents.list).toHaveBeenCalledWith(undefined)
      const parsed = parseResult(result) as any
      expect(parsed.agents).toHaveLength(1)
      expect(parsed.agents[0].sessionKey).toBe('sub-1')
    })

    it('passes parentSessionKey filter', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await invoke(tools, 'agents_list', { parentSessionKey: 'agent:main:thread:t1' })
      expect(deps.agents.list).toHaveBeenCalledWith('agent:main:thread:t1')
    })
  })

  // ── notifications ───────────────────────────────────────────────────────

  describe('notifications_send', () => {
    it('calls deps.notifications.send and returns id', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'notifications_send', { title: 'Build done', severity: 'info' })
      expect(deps.notifications.send).toHaveBeenCalledWith({
        title: 'Build done',
        body: undefined,
        severity: 'info',
        entityId: undefined,
        sessionKey: 'agent:main:thread:t1'
      })
      const parsed = parseResult(result) as any
      expect(parsed.id).toBe('n-1')
    })

    it('passes severity, body, and entityId', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await invoke(tools, 'notifications_send', {
        title: 'Deploy failed',
        body: 'Check logs',
        severity: 'error',
        entityId: 'deploy-123'
      })
      expect(deps.notifications.send).toHaveBeenCalledWith({
        title: 'Deploy failed',
        body: 'Check logs',
        severity: 'error',
        entityId: 'deploy-123',
        sessionKey: 'agent:main:thread:t1'
      })
    })
  })

  // ── planning / issues ──────────────────────────────────────────────────

  describe('create_issue', () => {
    it('calls deps.planning.createIssue and returns the created issue', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'create_issue', {
        orgId: 'hexafield',
        projectId: 'sovereign',
        remote: 'origin',
        title: 'Fix the thing',
        body: 'Details here',
        labels: ['bug'],
        assignees: ['alex']
      })
      expect(deps.planning.createIssue).toHaveBeenCalledWith({
        orgId: 'hexafield',
        projectId: 'sovereign',
        remote: 'origin',
        title: 'Fix the thing',
        body: 'Details here',
        labels: ['bug'],
        assignees: ['alex']
      })
      const parsed = parseResult(result) as any
      expect(parsed.id).toBe('i-1')
    })
  })

  describe('update_planning_node', () => {
    it('calls deps.planning.updateIssue with partial fields', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'update_planning_node', {
        orgId: 'hexafield',
        projectId: 'sovereign',
        issueId: 'i-1',
        state: 'closed',
        labels: ['done']
      })
      expect(deps.planning.updateIssue).toHaveBeenCalledWith({
        orgId: 'hexafield',
        projectId: 'sovereign',
        issueId: 'i-1',
        state: 'closed',
        labels: ['done'],
        title: undefined,
        body: undefined
      })
      const parsed = parseResult(result) as any
      expect(parsed.state).toBe('closed')
    })
  })

  // ── orgs ────────────────────────────────────────────────────────────────

  describe('list_orgs', () => {
    it('returns orgs from deps.orgs.list', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'list_orgs', {})
      expect(deps.orgs.list).toHaveBeenCalled()
      const parsed = parseResult(result) as any
      expect(parsed.orgs).toHaveLength(1)
      expect(parsed.orgs[0].id).toBe('_global')
    })
  })

  // ── meetings ────────────────────────────────────────────────────────────

  describe('read_meeting', () => {
    it('lists meetings when no meetingId provided', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'read_meeting', { orgId: 'atlas' })
      expect(deps.meetings.list).toHaveBeenCalledWith('atlas', 20)
      const parsed = parseResult(result) as any
      expect(parsed.meetings).toHaveLength(1)
      expect(parsed.meetings[0].title).toBe('Standup')
    })

    it('respects explicit limit for listing', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      await invoke(tools, 'read_meeting', { orgId: 'atlas', limit: 5 })
      expect(deps.meetings.list).toHaveBeenCalledWith('atlas', 5)
    })

    it('reads a specific meeting when meetingId provided', async () => {
      const deps = makeDeps()
      const tools = getTools(deps)
      const result = await invoke(tools, 'read_meeting', { orgId: 'atlas', meetingId: 'm-1' })
      expect(deps.meetings.read).toHaveBeenCalledWith('atlas', 'm-1')
      expect(deps.meetings.list).not.toHaveBeenCalled()
      const parsed = parseResult(result) as any
      expect(parsed.transcript).toBe('hello')
      expect(parsed.summary).toBe('quick sync')
    })

    it('returns "not found" text for a missing meeting', async () => {
      const deps = makeDeps({
        meetings: {
          list: vi.fn().mockResolvedValue([]),
          read: vi.fn().mockResolvedValue(null)
        }
      })
      const tools = getTools(deps)
      const result = await invoke(tools, 'read_meeting', { orgId: 'atlas', meetingId: 'm-gone' })
      expect(result.content[0].text).toContain('not found')
      expect(result.content[0].text).toContain('m-gone')
    })
  })

  describe('task tools', () => {
    function taskDeps() {
      return {
        create: vi.fn().mockResolvedValue({ id: 'task://1', name: 'n', state: 'pending', threadId: null }),
        update: vi.fn().mockResolvedValue({}),
        get: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        link: vi.fn().mockResolvedValue(undefined),
        unlink: vi.fn().mockResolvedValue(undefined),
        summary: vi.fn().mockResolvedValue({}),
        importItem: vi.fn().mockResolvedValue({ task: { id: 'task://1' }, created: true })
      }
    }

    it('offers task_import instead of task_import_pr', () => {
      const names = Object.keys(getTools(makeDeps({ tasks: taskDeps() })))
      expect(names).toContain('task_import')
      expect(names).not.toContain('task_import_pr')
    })

    it('task_import forwards a refKey, a URL or a plan with the calling thread', async () => {
      const tasks = taskDeps()
      const tools = getTools(makeDeps({ tasks }))
      await invoke(tools, 'task_import', { ref: 'github:github.com/org/repo#12', threadId: 't9' })
      await invoke(tools, 'task_import', { url: 'https://github.com/org/repo/issues/3' })
      const result = await invoke(tools, 'task_import', {
        plan: { project: 'sovereign', path: 'plans/forge.md' },
        parentTaskIds: ['task://stream'],
        membrane: 'coasys'
      })
      expect(tasks.importItem.mock.calls.map((c) => c[0])).toEqual([
        expect.objectContaining({ ref: 'github:github.com/org/repo#12', threadId: 't9', sourceThreadId: 't1' }),
        expect.objectContaining({ url: 'https://github.com/org/repo/issues/3', sourceThreadId: 't1' }),
        expect.objectContaining({
          plan: { project: 'sovereign', path: 'plans/forge.md' },
          parentTaskIds: ['task://stream'],
          membrane: 'coasys'
        })
      ])
      expect(parseResult(result)).toEqual({ task: { id: 'task://1' }, created: true })
    })

    it('task_import needs exactly one of ref, url or plan', async () => {
      const tasks = taskDeps()
      const tools = getTools(makeDeps({ tasks }))
      await expect(invoke(tools, 'task_import', {})).rejects.toThrow(/exactly one/)
      await expect(
        invoke(tools, 'task_import', { ref: 'org/repo#1', url: 'https://github.com/org/repo/pull/1' })
      ).rejects.toThrow(/exactly one/)
      expect(tasks.importItem).not.toHaveBeenCalled()
    })

    it('task_list passes the Forge filters through', async () => {
      const tasks = taskDeps()
      await invoke(getTools(makeDeps({ tasks })), 'task_list', {
        membrane: 'coasys',
        repo: 'coasys/ad4m',
        workstream: 'task://s',
        providerKind: 'change',
        streamsOnly: true
      })
      expect(tasks.list).toHaveBeenCalledWith(
        expect.objectContaining({
          membrane: 'coasys',
          repo: 'coasys/ad4m',
          workstream: 'task://s',
          providerKind: 'change',
          isStream: true
        })
      )
    })

    it('task_create with stream: true creates an unassigned stream', async () => {
      const tasks = taskDeps()
      await invoke(getTools(makeDeps({ tasks })), 'task_create', { name: 'Plan 20', stream: true, autoAssign: true })
      expect(tasks.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Plan 20', isStream: true, autoAssign: false, sourceThreadId: 't1' })
      )
    })
  })
})
