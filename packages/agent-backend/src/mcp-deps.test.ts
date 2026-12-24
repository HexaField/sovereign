import { describe, expect, it, vi } from 'vitest'
import { defaults } from '@sovereign/config'
import { buildSovereignMcpDeps, type SubagentDefaults } from './mcp-deps.js'
import { createAgentRoutes } from './harness/route.js'

function setup(defaults: () => SubagentDefaults) {
  const spawnSubagent = vi.fn(async () => 'child-1')
  const backend = { spawnSubagent }
  const deps = buildSovereignMcpDeps({
    routing: { forSession: () => backend, forKind: () => backend, all: () => [] },
    subagentDefaults: defaults
  } as any)
  return { deps, spawnSubagent }
}

describe('agents.spawn', () => {
  it('reads the subagent defaults at each spawn, so a config change applies to the next subagent', async () => {
    let current: SubagentDefaults = { model: 'model-a', timeoutMinutes: 240 }
    const { deps, spawnSubagent } = setup(() => current)

    await deps.agents!.spawn('parent', { task: 't' })
    expect(spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'model-a' }, timeoutMs: 240 * 60_000 })
    )

    current = { model: 'model-b', timeoutMinutes: 30 }
    await deps.agents!.spawn('parent', { task: 't' })
    expect(spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'model-b' }, timeoutMs: 30 * 60_000 })
    )
  })

  it('leaves the timeout to the backend default when config sets none', async () => {
    const { deps, spawnSubagent } = setup(() => ({}))
    await deps.agents!.spawn('parent', { task: 't' })
    expect((spawnSubagent.mock.calls[0] as any[])[1]).not.toHaveProperty('timeoutMs')
  })
})

describe('notifications.send', () => {
  function notificationSetup() {
    const send = vi.fn()
    const threads = new Map([['t1', { id: 't1' }]])
    const deps = buildSovereignMcpDeps({
      routing: {
        registry: {
          getBySession: (key: string) => (key === 'local-session' ? { sessionKey: key, threadKey: 't1' } : undefined)
        }
      },
      threadManager: { get: (id: string) => threads.get(id) },
      notificationsModule: { send }
    } as any)
    return { deps, sent: () => send.mock.calls.map(([n]) => n) }
  }

  it.each([
    ['a thread under its own id', 't1'],
    ['a thread under the legacy key', 'agent:main:thread:t1'],
    ['a session the registry binds to a thread', 'local-session']
  ])('links the notification to the calling thread: %s', (_name, sessionKey) => {
    const { deps, sent } = notificationSetup()
    const { id } = deps.notifications!.send({ title: 'Build done', entityId: 'issue-42', sessionKey })
    expect(sent()).toEqual([
      expect.objectContaining({
        id,
        title: 'Build done',
        body: '',
        severity: 'info',
        source: 'sovereign-agent',
        read: false,
        entityType: 'thread',
        entityId: 't1'
      })
    ])
  })

  it.each([
    ['a caller that is no thread', 'subagent-1'],
    ['an unknown caller', undefined]
  ])('keeps the entity the agent named for %s', (_name, sessionKey) => {
    const { deps, sent } = notificationSetup()
    deps.notifications!.send({ title: 'Build done', entityId: 'issue-42', sessionKey })
    expect(sent()[0]).toMatchObject({ entityId: 'issue-42' })
    expect(sent()[0]).not.toHaveProperty('entityType')
  })
})

describe('agents.list', () => {
  it('lists only live subagents, not the finished ones left idle', async () => {
    const listSubagents = vi.fn(async () => [
      { sessionKey: 'a', label: 'working one', status: 'working' },
      { sessionKey: 'b', label: 'finished one', status: 'idle' }
    ])
    const deps = buildSovereignMcpDeps({ routing: { all: () => [{ backend: { listSubagents } }] } } as any)
    expect(await deps.agents!.list('parent')).toEqual([{ sessionKey: 'a', label: 'working one', status: 'working' }])
    expect(listSubagents).toHaveBeenCalledWith('parent')
  })
})

describe('harnesses', () => {
  function harnessSetup(
    defaults: SubagentDefaults = { model: 'claude-model', timeoutMinutes: 30 },
    thread?: { subagentHarness?: string; subagentBackend?: string; subagentModel?: string }
  ) {
    const spawnSubagent = vi.fn(async () => 'child-1')
    const stopSubagent = vi.fn(async () => {})
    const listSubagents = vi.fn(async () => [{ sessionKey: 'claude-child', label: 'c', status: 'working' }])
    const backend = { spawnSubagent, stopSubagent, listSubagents }
    const runner = {
      spawn: vi.fn(async () => 'harness-1'),
      list: vi.fn(() => [
        { sessionKey: 'harness-1', parentKey: 'parent', label: 'd', status: 'working' as const, task: 't' }
      ]),
      has: vi.fn((key: string) => key === 'harness-1'),
      stop: vi.fn(async () => {}),
      describe: vi.fn(() => ['claude: Claude Code', 'devin: devin'])
    }
    const profiles = {
      claude: { adapter: 'claude' as const },
      opus: { adapter: 'claude' as const, model: 'claude-opus-x' },
      local: { adapter: 'local-llm' as const },
      devin: { adapter: 'devin' as const, model: 'swe-2-high' }
    }
    const threadManager = thread
      ? { get: (id: string) => (id === 'parent' ? { id: 'parent', ...thread } : undefined) }
      : undefined
    const deps = buildSovereignMcpDeps({
      routing: { forSession: () => backend, forKind: () => backend, all: () => [{ backend }] },
      subagentDefaults: () => defaults,
      ...(threadManager ? { threadManager } : {}),
      harnesses: { runner, profiles: () => profiles }
    } as any)
    return { deps, runner, spawnSubagent, stopSubagent, listSubagents }
  }

  it('runs a non-claude profile on the runner with the model asked for and the configured time limit', async () => {
    const { deps, runner, spawnSubagent } = harnessSetup()
    const result = await deps.agents!.spawn('parent', {
      task: 't',
      cwd: '~/workspaces/coasys/ad4m',
      label: 'l',
      harness: 'devin',
      model: 'swe-2-medium'
    })
    // The result names the harness the run uses (the runner's list has no model for it here).
    expect(result).toEqual({ sessionKey: 'harness-1', harness: 'devin' })
    expect(runner.spawn).toHaveBeenCalledWith('parent', {
      harness: 'devin',
      requestedHarness: 'devin',
      task: 't',
      cwd: '~/workspaces/coasys/ad4m',
      label: 'l',
      model: 'swe-2-medium',
      timeoutMs: 30 * 60_000
    })
    expect(spawnSubagent).not.toHaveBeenCalled()
  })

  it('takes subagentDefaults.harness when the call names none, else claude', async () => {
    const { deps, runner, spawnSubagent } = harnessSetup({ harness: 'devin' })
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w' })
    expect(runner.spawn).toHaveBeenCalledWith('parent', expect.objectContaining({ harness: 'devin' }))
    await deps.agents!.spawn('parent', { task: 't', harness: 'claude' })
    expect(spawnSubagent).toHaveBeenCalledTimes(1)
    const plain = harnessSetup({})
    await plain.deps.agents!.spawn('parent', { task: 't' })
    expect(plain.spawnSubagent).toHaveBeenCalledTimes(1)
    expect(plain.runner.spawn).not.toHaveBeenCalled()
  })

  it('passes the resolved harness name through to the backend spawn', async () => {
    const { deps, spawnSubagent } = harnessSetup({})
    await deps.agents!.spawn('parent', { task: 't', harness: 'opus' })
    expect(spawnSubagent).toHaveBeenLastCalledWith('parent', expect.objectContaining({ harness: 'opus' }))
    await deps.agents!.spawn('parent', { task: 't' })
    expect(spawnSubagent).toHaveBeenLastCalledWith('parent', expect.objectContaining({ harness: 'claude' }))
  })

  it("keeps claude profiles on the backend: the call's model first, then the thread's and global, then the profile", async () => {
    const { deps, spawnSubagent } = harnessSetup({})
    expect(await deps.agents!.spawn('parent', { task: 't', harness: 'opus' })).toEqual({
      sessionKey: 'child-1',
      harness: 'opus',
      model: 'claude-opus-x'
    })
    expect(spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'claude-opus-x' } })
    )
    await deps.agents!.spawn('parent', { task: 't', harness: 'opus', model: 'claude-sonnet-y' })
    expect(spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'claude-sonnet-y' } })
    )
    const global = harnessSetup({ model: 'claude-global' })
    await global.deps.agents!.spawn('parent', { task: 't', harness: 'opus', model: 'claude-sonnet-y' })
    expect(global.spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'claude-sonnet-y' } })
    )
    await global.deps.agents!.spawn('parent', { task: 't', harness: 'opus' })
    expect(global.spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'claude-global' } })
    )
  })

  it("a configured model goes with its configured harness: a thread's devin model does not reach a claude spawn", async () => {
    const { deps, spawnSubagent } = harnessSetup({}, { subagentHarness: 'devin', subagentModel: 'swe-2-medium' })
    await deps.agents!.spawn('parent', { task: 't', harness: 'opus' })
    expect(spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'claude-opus-x' } })
    )
    // A thread model with no thread harness still applies to whatever harness runs.
    const modelOnly = harnessSetup({}, { subagentModel: 'claude-thread' })
    await modelOnly.deps.agents!.spawn('parent', { task: 't' })
    expect(modelOnly.spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'claude-thread' } })
    )
  })

  it('runs on the overflow profile instead of queueing when the chosen profile is at its cap', async () => {
    const running = { devin: 2 }
    const runner = {
      spawn: vi.fn(async () => 'harness-1'),
      list: vi.fn(() => []),
      has: vi.fn(),
      stop: vi.fn(),
      describe: vi.fn()
    }
    const spawnSubagent = vi.fn(async () => 'child-1')
    const backend = { spawnSubagent, listSubagents: vi.fn(async () => []) }
    const profiles = {
      claude: { adapter: 'claude' as const, model: 'claude-sonnet-x' },
      devin: { adapter: 'devin' as const, maxConcurrent: 2, overflow: 'claude' as string | undefined }
    }
    const deps = buildSovereignMcpDeps({
      routing: { forSession: () => backend, forKind: () => backend, all: () => [{ backend }] },
      subagentDefaults: () => ({ harness: 'devin' }),
      harnesses: { runner, profiles: () => profiles, running: (h: string) => running[h as 'devin'] ?? 0 }
    } as any)
    // At the cap: the spawn runs on claude with that profile's model.
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w' })
    expect(runner.spawn).not.toHaveBeenCalled()
    expect(spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ harness: 'claude', model: { provider: '', model: 'claude-sonnet-x' } })
    )
    // Under the cap: devin first.
    running.devin = 1
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w' })
    expect(runner.spawn).toHaveBeenCalledWith('parent', expect.objectContaining({ harness: 'devin' }))
    // No overflow profile: the spawn goes to the runner, which queues it.
    running.devin = 2
    profiles.devin.overflow = undefined
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w' })
    expect(runner.spawn).toHaveBeenCalledTimes(2)
  })

  it('refuses an unknown profile, and a non-claude one when no runner is wired', async () => {
    const { deps } = harnessSetup()
    await expect(deps.agents!.spawn('parent', { task: 't', harness: 'nope' })).rejects.toThrow(/unknown harness nope/)
    const bare = buildSovereignMcpDeps({ routing: { forSession: () => ({}), all: () => [] } } as any)
    await expect(bare.agents!.spawn('parent', { task: 't', harness: 'devin' })).rejects.toThrow(/harness devin/)
  })

  it('caps running subagents per parent across every harness', async () => {
    const { deps, runner, listSubagents } = harnessSetup()
    listSubagents.mockResolvedValue([
      { sessionKey: 'c1', label: 'c', status: 'working' },
      { sessionKey: 'c2', label: 'c', status: 'working' },
      { sessionKey: 'c3', label: 'c', status: 'working' }
    ])
    // 3 Claude children plus 1 harness run: the fifth is refused, on either side.
    await expect(deps.agents!.spawn('parent', { task: 't', harness: 'devin', cwd: '/w' })).rejects.toThrow(/max 4/)
    await expect(deps.agents!.spawn('parent', { task: 't' })).rejects.toThrow(/max 4/)
    expect(runner.spawn).not.toHaveBeenCalled()
  })

  it('counts a harness run once when routing lists it too (the harness backend)', async () => {
    const { deps, runner, listSubagents } = harnessSetup()
    listSubagents.mockResolvedValue([
      { sessionKey: 'c1', label: 'c', status: 'working' },
      { sessionKey: 'c2', label: 'c', status: 'working' },
      { sessionKey: 'harness-1', label: 'd', status: 'working', task: 't' }
    ] as any)
    expect((await deps.agents!.list('parent')).map((s) => s.sessionKey)).toEqual(['c1', 'c2', 'harness-1'])
    // 3 running: a fourth may start.
    await deps.agents!.spawn('parent', { task: 't', harness: 'devin', cwd: '/w' })
    expect(runner.spawn).toHaveBeenCalledTimes(1)
  })

  it('lists harness runs beside the backend subagents, stops them on the runner, and describes the profiles', async () => {
    const { deps, runner, stopSubagent } = harnessSetup()
    expect(await deps.agents!.list('parent')).toEqual([
      { sessionKey: 'claude-child', label: 'c', status: 'working' },
      { sessionKey: 'harness-1', label: 'd', status: 'working', task: 't' }
    ])
    expect(runner.list).toHaveBeenCalledWith('parent')
    await deps.agents!.stop('harness-1')
    expect(runner.stop).toHaveBeenCalledWith('harness-1')
    expect(stopSubagent).not.toHaveBeenCalled()
    await deps.agents!.stop('claude-child')
    expect(stopSubagent).toHaveBeenCalledWith('claude-child')
    expect(deps.agents!.harnesses!()).toEqual(['claude: Claude Code', 'devin: devin'])
  })

  // The call's arg > thread subagentHarness > mapped legacy subagentBackend > global default > claude.
  it('a thread subagentHarness picks the run harness when the call names none; the call arg overrides it', async () => {
    const { deps, runner, spawnSubagent } = harnessSetup({}, { subagentHarness: 'devin' })
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w' })
    expect(runner.spawn).toHaveBeenCalledWith('parent', expect.objectContaining({ harness: 'devin' }))
    expect((runner.spawn.mock.calls[0] as any[])[1]).not.toHaveProperty('requestedHarness')
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w', harness: 'opus' })
    expect(runner.spawn).toHaveBeenCalledTimes(1)
    expect(spawnSubagent).toHaveBeenLastCalledWith('parent', expect.objectContaining({ harness: 'opus' }))
  })

  it('the call arg beats the global default', async () => {
    const { deps, runner, spawnSubagent } = harnessSetup({ harness: 'claude', backend: 'claude-code' })
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w', harness: 'devin' })
    expect(runner.spawn).toHaveBeenCalledWith('parent', expect.objectContaining({ harness: 'devin' }))
    await deps.agents!.spawn('parent', { task: 't', harness: 'opus' })
    expect(spawnSubagent).toHaveBeenLastCalledWith(
      'parent',
      expect.objectContaining({ model: { provider: '', model: 'claude-opus-x' } })
    )
  })

  it('a legacy subagentBackend reads as the profile with the matching adapter', async () => {
    const { deps, spawnSubagent } = harnessSetup({}, { subagentBackend: 'claude-code' })
    await deps.agents!.spawn('parent', { task: 't' })
    expect(spawnSubagent).toHaveBeenCalledTimes(1)
    // And the local-llm kind maps to the local profile, which still spawns on the backend.
    const local = harnessSetup({}, { subagentBackend: 'local-llm' })
    await local.deps.agents!.spawn('parent', { task: 't' })
    expect(local.spawnSubagent).toHaveBeenCalledTimes(1)
    expect(local.runner.spawn).not.toHaveBeenCalled()
  })

  it('an explicit subagentHarness beats the legacy field; the field still wins over global defaults', async () => {
    const { deps, runner } = harnessSetup(
      { harness: 'claude' },
      { subagentHarness: 'devin', subagentBackend: 'local-llm' }
    )
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w' })
    expect(runner.spawn).toHaveBeenCalledWith('parent', expect.objectContaining({ harness: 'devin' }))
    const legacy = harnessSetup({ harness: 'devin' }, { subagentBackend: 'local-llm' })
    await legacy.deps.agents!.spawn('parent', { task: 't' })
    expect(legacy.spawnSubagent).toHaveBeenCalledTimes(1)
    expect(legacy.runner.spawn).not.toHaveBeenCalled()
  })

  it('a thread subagentHarness of a non-claude profile runs on the harness runner', async () => {
    const { deps, runner, spawnSubagent } = harnessSetup({}, { subagentHarness: 'devin' })
    await deps.agents!.spawn('parent', { task: 't', cwd: '/w', model: 'swe-2-medium' })
    expect(runner.spawn).toHaveBeenCalledWith(
      'parent',
      expect.objectContaining({ harness: 'devin', model: 'swe-2-medium' })
    )
    expect(spawnSubagent).not.toHaveBeenCalled()
  })

  it('an unknown thread subagentHarness is rejected like an unknown arg', async () => {
    const { deps } = harnessSetup({}, { subagentHarness: 'nope' })
    await expect(deps.agents!.spawn('parent', { task: 't' })).rejects.toThrow(/unknown harness nope/)
  })

  it("a thread's subagent route runs its version on its provider's endpoint; the call's model overrides the version", async () => {
    const runner = {
      spawn: vi.fn(async () => 'harness-1'),
      list: vi.fn(() => []),
      has: vi.fn(() => false),
      stop: vi.fn(async () => {}),
      describe: vi.fn(() => [])
    }
    const profiles = {
      claude: { adapter: 'claude' as const },
      pi: { adapter: 'pi' as const, endpoint: 'lab', allowedRoots: ['~/w'] },
      'pi-ds': { adapter: 'pi' as const, endpoint: 'deepseek', allowedRoots: ['~/w'] }
    }
    const subagentRoute = { harness: 'pi', provider: 'deepseek', model: 'deepseek-flash', version: 'deepseek-flash' }
    const routes = createAgentRoutes({
      config: () => ({
        providers: defaults.agentBackend.providers,
        harnesses: profiles,
        endpoints: defaults.agentBackend.endpoints
      }),
      home: '/nonexistent',
      dataDir: '/nonexistent/data',
      hasSecret: () => true
    })
    const thread = { id: 'parent', subagentRoute, subagentHarness: 'pi-ds', subagentModel: 'deepseek-flash' }
    const deps = buildSovereignMcpDeps({
      routing: { forSession: () => ({}), forKind: () => ({}), all: () => [] },
      subagentDefaults: () => ({ harness: 'devin' }),
      threadManager: { get: (id: string) => (id === 'parent' ? thread : undefined) },
      harnesses: { runner, profiles: () => profiles, routeRun: (r: typeof subagentRoute) => routes.run(r) }
    } as any)
    await deps.agents!.spawn('parent', { task: 't', cwd: '~/w' })
    expect(runner.spawn).toHaveBeenCalledWith('parent', {
      harness: 'pi-ds',
      task: 't',
      cwd: '~/w',
      model: 'deepseek-flash',
      endpoint: 'deepseek'
    })
    await deps.agents!.spawn('parent', { task: 't', cwd: '~/w', model: 'other' })
    expect(runner.spawn).toHaveBeenLastCalledWith('parent', {
      harness: 'pi-ds',
      task: 't',
      cwd: '~/w',
      model: 'other',
      endpoint: 'deepseek'
    })
  })
})

describe('sessions.send', () => {
  // A thread's session key is its bare id: the chat module and the UI use that key.
  function sendSetup(registry: Record<string, string> = {}) {
    const sendMessage = vi.fn(async () => {})
    const deps = buildSovereignMcpDeps({
      routing: {
        forSession: () => ({ sendMessage }),
        registry: {
          getByThread: (id: string) => (registry[id] ? { sessionKey: registry[id] } : undefined),
          getBySession: () => undefined
        }
      }
    } as any)
    return { deps, sendMessage }
  }
  const T = '657e7ee2-e551-40bc-93fd-b7dbb55dad5b'

  it('sends to the bare thread id for a thread with no session yet (not a hidden legacy key)', async () => {
    const { deps, sendMessage } = sendSetup()
    await deps.sessions!.send(T, 'hi')
    expect(sendMessage).toHaveBeenCalledWith(T, 'hi')
  })

  it('resolves a unique thread-id prefix to the thread, and refuses an unknown or ambiguous one', async () => {
    const sendMessage = vi.fn(async () => {})
    const threads = [
      { id: T },
      { id: 'aaaa1111-0000-4000-8000-000000000001' },
      { id: 'aaaa1111-0000-4000-8000-000000000002' }
    ]
    const deps = buildSovereignMcpDeps({
      routing: {
        forSession: () => ({ sendMessage }),
        registry: { getByThread: () => undefined, getBySession: () => undefined }
      },
      threadManager: { get: (id: string) => threads.find((t) => t.id === id), list: () => threads }
    } as any)
    // A truncated id once started a hidden second session beside the real thread.
    await deps.sessions!.send(T.slice(0, 8), 'hi')
    expect(sendMessage).toHaveBeenCalledWith(T, 'hi')
    await expect(deps.sessions!.send('aaaa1111', 'hi')).rejects.toThrow(/matches 2 threads/)
    await expect(deps.sessions!.send('deadbeef', 'hi')).rejects.toThrow(/no thread or session/)
    // A stored record from an old hidden session under the short key does not win over the thread.
    const ghostDeps = buildSovereignMcpDeps({
      routing: {
        forSession: () => ({ sendMessage }),
        registry: {
          getByThread: (id: string) => (id === T.slice(0, 8) ? { sessionKey: id, threadKey: id } : undefined),
          getBySession: () => undefined
        }
      },
      threadManager: { get: (id: string) => threads.find((t) => t.id === id), list: () => threads }
    } as any)
    await ghostDeps.sessions!.send(T.slice(0, 8), 'again')
    expect(sendMessage).toHaveBeenLastCalledWith(T, 'again')
    // A full id with no thread (a subagent's key) still goes through.
    await deps.sessions!.send('bbbbbbbb-0000-4000-8000-000000000003', 'hi')
    expect(sendMessage).toHaveBeenLastCalledWith('bbbbbbbb-0000-4000-8000-000000000003', 'hi')
  })

  it('treats the legacy agent:main:thread: form as the same thread', async () => {
    const { deps, sendMessage } = sendSetup()
    await deps.sessions!.send(`agent:main:thread:${T}`, 'hi')
    expect(sendMessage).toHaveBeenCalledWith(T, 'hi')
  })

  it('ignores a stale registry record that still names the legacy key', async () => {
    const { deps, sendMessage } = sendSetup({ [T]: `agent:main:thread:${T}` })
    await deps.sessions!.send(T, 'hi')
    expect(sendMessage).toHaveBeenCalledWith(T, 'hi')
  })

  it("tells the bus, so the session's next turn reads as started by another thread", async () => {
    const sendMessage = vi.fn(async () => {})
    const emitted: Array<{ type: string; payload: unknown }> = []
    const deps = buildSovereignMcpDeps({
      bus: { emit: (e: { type: string; payload: unknown }) => void emitted.push(e) },
      routing: {
        forSession: () => ({ sendMessage }),
        registry: { getByThread: () => undefined, getBySession: () => undefined }
      }
    } as any)
    await deps.sessions!.send(T, 'Please review the gear PR')
    expect(emitted).toEqual([
      expect.objectContaining({
        type: 'chat.message.injected',
        payload: { sessionKey: T, via: 'agent', preview: 'Please review the gear PR' }
      })
    ])
    // Emitted before the send, so a busy status the send causes finds it.
    expect(sendMessage).toHaveBeenCalledWith(T, 'Please review the gear PR')
  })

  it('uses the registry binding when the thread has one', async () => {
    const { deps, sendMessage } = sendSetup({ [T]: 'local-llm:abc' })
    await deps.sessions!.send(`agent:main:thread:${T}`, 'hi')
    expect(sendMessage).toHaveBeenCalledWith('local-llm:abc', 'hi')
  })
})

describe('threads.create (thread_create)', () => {
  const CALLER = '11111111-1111-4111-8111-111111111111'
  function setupCreate() {
    const sendMessage = vi.fn(async () => {})
    const created: any[] = []
    const threadManager = {
      get: (id: string) => (id === CALLER ? { id, membraneId: 'coasys' } : created.find((t) => t.id === id)),
      list: () => created,
      create: vi.fn((o: any) => {
        const t = { id: `22222222-2222-4222-8222-22222222222${created.length}`, ...o }
        created.push(t)
        return t
      })
    }
    const backend = { sendMessage }
    const deps = buildSovereignMcpDeps({
      routing: { forSession: () => backend, registry: { getByThread: () => undefined, getBySession: () => undefined } },
      threadManager
    } as any)
    return { deps, threadManager, sendMessage }
  }

  it('takes the calling thread membrane when none is named', async () => {
    const { deps, threadManager } = setupCreate()
    const made = await deps.threads!.create({ label: 'Child', calledBy: CALLER })
    expect(threadManager.create).toHaveBeenCalledWith({ label: 'Child', membraneId: 'coasys' })
    expect(made).toMatchObject({ label: 'Child', membraneId: 'coasys' })
  })

  it('a named membrane wins over the caller one', async () => {
    const { deps, threadManager } = setupCreate()
    await deps.threads!.create({ label: 'Child', membrane: 'other', calledBy: CALLER })
    expect(threadManager.create).toHaveBeenCalledWith({ label: 'Child', membraneId: 'other' })
  })

  it('delivers the prompt to the new thread like sessions_send, and sends nothing without one', async () => {
    const { deps, sendMessage } = setupCreate()
    const made = await deps.threads!.create({ label: 'Quiet', calledBy: CALLER })
    expect(sendMessage).not.toHaveBeenCalled()
    const talked = await deps.threads!.create({ label: 'Talk', prompt: 'start here', calledBy: CALLER })
    expect(sendMessage).toHaveBeenCalledWith(talked.id, 'start here')
    expect(talked.id).not.toBe(made.id)
  })

  it('is not bound without a thread manager', () => {
    const deps = buildSovereignMcpDeps({ routing: {} } as any)
    expect(deps.threads).toBeUndefined()
  })
})
