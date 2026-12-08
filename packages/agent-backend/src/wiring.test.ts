// Membrane → session context injection resolver tests.
//
// `makeMembraneAppendResolver` is the bridge between the membrane layer
// and the Claude Code adapter — given a session key, it resolves the
// thread, looks up its membrane, and returns the rendered CONTEXT.md
// body to be appended to the SDK's preset system prompt.

import { describe, it, expect } from 'vitest'
import type { MembraneManager } from '@sovereign/membranes'
import type { ThreadManager } from '@sovereign/threads'
import { makeMembraneAppendResolver, makePresenceAwareAppendResolver } from './wiring.js'

function stubThreads(
  map: Record<
    string,
    { membraneId?: string; subagentBackend?: string; subagentHarness?: string; subagentModel?: string }
  >
): ThreadManager {
  return {
    get(key: string) {
      return map[key] as any
    }
  } as unknown as ThreadManager
}

function stubMembranes(contextByMembraneId: Record<string, string | null>): MembraneManager {
  return {
    renderContext(id: string) {
      return Object.prototype.hasOwnProperty.call(contextByMembraneId, id) ? contextByMembraneId[id] : null
    }
  } as unknown as MembraneManager
}

describe('makeMembraneAppendResolver', () => {
  it('returns undefined when membraneManager is missing', () => {
    const resolver = makeMembraneAppendResolver(undefined, stubThreads({}))
    expect(resolver).toBeUndefined()
  })

  it('returns undefined when threadManager is missing', () => {
    const resolver = makeMembraneAppendResolver(stubMembranes({}), undefined)
    expect(resolver).toBeUndefined()
  })

  it('maps agent:main:main → thread "main"', () => {
    const resolver = makeMembraneAppendResolver(
      stubMembranes({ personal: '# Personal context' }),
      stubThreads({ main: { membraneId: 'personal' } })
    )!
    expect(resolver('agent:main:main')).toBe('# Personal context')
  })

  it('maps agent:main:thread:<key> → thread "<key>"', () => {
    const resolver = makeMembraneAppendResolver(
      stubMembranes({ adam: 'AD4M context' }),
      stubThreads({ sovereign: { membraneId: 'adam' } })
    )!
    expect(resolver('agent:main:thread:sovereign')).toBe('AD4M context')
  })

  it('returns undefined for subagent / cron / unknown session keys', () => {
    const resolver = makeMembraneAppendResolver(
      stubMembranes({ personal: 'ctx' }),
      stubThreads({ main: { membraneId: 'personal' } })
    )!
    expect(resolver('agent:main:subagent:abc')).toBeUndefined()
    expect(resolver('agent:main:cron:xyz')).toBeUndefined()
    expect(resolver('')).toBeUndefined()
  })

  it('returns undefined when the thread is unknown', () => {
    const resolver = makeMembraneAppendResolver(
      stubMembranes({ personal: 'ctx' }),
      stubThreads({}) // no threads at all
    )!
    expect(resolver('agent:main:thread:ghost')).toBeUndefined()
  })

  it('returns undefined when the thread has no membraneId', () => {
    const resolver = makeMembraneAppendResolver(
      stubMembranes({ personal: 'ctx' }),
      stubThreads({ orphan: { membraneId: undefined } })
    )!
    expect(resolver('agent:main:thread:orphan')).toBeUndefined()
  })

  it('returns undefined when the membrane has no CONTEXT.md', () => {
    const resolver = makeMembraneAppendResolver(
      stubMembranes({ personal: null }),
      stubThreads({ main: { membraneId: 'personal' } })
    )!
    expect(resolver('agent:main:main')).toBeUndefined()
  })
})

describe('makePresenceAwareAppendResolver — subagent routing injection', () => {
  const noPresence = {
    internalThreadId: () => null,
    gatewayThreadId: () => null
  }

  it('injects subagent routing when thread has subagentHarness', () => {
    const resolver = makePresenceAwareAppendResolver(
      stubMembranes({}),
      stubThreads({ 'thread-1': { subagentHarness: 'local' } }),
      noPresence
    )!
    const result = resolver('agent:main:thread:thread-1')
    expect(result).toContain('Subagent Routing')
    expect(result).toContain('`agents_spawn` harness: `local`')
    // The routing governs agents_spawn, the delegation path.
    expect(result).toContain('`agents_spawn`, the way to delegate work to a subagent')
    expect(result).not.toContain('stays disabled')
    // The block states the real priority: the call's choice first, and where the effective one shows.
    expect(result).toContain(
      "Priority: the call's `harness` and `model` > the thread's subagent setting > the global default > claude."
    )
    expect(result).toContain('the `agents_spawn` result names the harness and model each run uses')
    expect(result).not.toContain('cannot override')
  })

  it('maps a legacy subagentBackend kind to the profile whose adapter matches', () => {
    const resolver = makePresenceAwareAppendResolver(
      stubMembranes({}),
      stubThreads({ 'thread-1b': { subagentBackend: 'local-llm' } }),
      noPresence,
      undefined,
      () => ({ claude: { adapter: 'claude' }, local: { adapter: 'local-llm' } })
    )!
    const result = resolver('agent:main:thread:thread-1b')
    expect(result).toContain('`agents_spawn` harness: `local`')
  })

  it('injects subagent routing when thread has subagentModel', () => {
    const resolver = makePresenceAwareAppendResolver(
      stubMembranes({}),
      stubThreads({ 'thread-2': { subagentModel: 'qwen3.6-35b-a3b' } }),
      noPresence
    )!
    const result = resolver('agent:main:thread:thread-2')
    expect(result).toContain('Subagent Routing')
    expect(result).toContain('qwen3.6-35b-a3b')
  })

  it('injects both harness and model when both configured', () => {
    const resolver = makePresenceAwareAppendResolver(
      stubMembranes({}),
      stubThreads({ 'thread-3': { subagentHarness: 'local', subagentModel: 'gemma-4-26b-a4b' } }),
      noPresence
    )!
    const result = resolver('agent:main:thread:thread-3')
    expect(result).toContain('`agents_spawn` harness: `local`')
    expect(result).toContain('gemma-4-26b-a4b')
  })

  it('does NOT inject subagent routing when thread has no subagent config', () => {
    const resolver = makePresenceAwareAppendResolver(stubMembranes({}), stubThreads({ 'thread-4': {} }), noPresence)!
    const result = resolver('agent:main:thread:thread-4')
    expect(result).toBeUndefined()
  })

  it('combines membrane context with subagent routing', () => {
    const resolver = makePresenceAwareAppendResolver(
      stubMembranes({ personal: '# Personal context' }),
      stubThreads({ 'thread-5': { membraneId: 'personal', subagentHarness: 'local' } }),
      noPresence
    )!
    const result = resolver('agent:main:thread:thread-5')
    expect(result).toContain('# Personal context')
    expect(result).toContain('Subagent Routing')
    expect(result).toContain('`agents_spawn` harness: `local`')
  })

  it('does not inject subagent routing for subagent session keys', () => {
    const resolver = makePresenceAwareAppendResolver(
      stubMembranes({}),
      stubThreads({ 'thread-6': { subagentHarness: 'local' } }),
      noPresence
    )!
    // Subagent sessions have key format agent:main:subagent:xxx — sessionKeyToThreadKey returns undefined
    const result = resolver('agent:main:subagent:some-child')
    expect(result).toBeUndefined()
  })
})
