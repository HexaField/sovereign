import { describe, it, expect } from 'vitest'
import { createRethinkThreads, type RethinkThreadsDeps } from './forge-rethink-threads.js'

type Thread = { label: string; harness?: string; membraneId?: string }

function setup(opts: { bound?: Record<string, string>; harness?: string } = {}) {
  const calls: string[] = []
  const threads = new Map<string, Thread>()
  const bound: Record<string, string> = { ...opts.bound }
  const queue: Array<{ id: string; status: string; thread: string }> = []
  let n = 0
  const backend = (kind: string) =>
    ({
      async createSession(_label: string, o: any) {
        calls.push(`${kind}.create ${o.threadKey} ${o.harness} ${o.cwd ?? '-'} seed=${o.seedHistory?.length ?? 0}`)
        return o.threadKey
      },
      async resetSession(key: string) {
        calls.push(`${kind}.reset ${key}`)
      },
      async abort(key: string) {
        calls.push(`${kind}.abort ${key}`)
      },
      async getFullHistory(key: string) {
        calls.push(`${kind}.history ${key}`)
        return [{ role: 'user', content: 'old', timestamp: 1 }]
      }
    }) as any
  const backends: Record<string, any> = { acp: backend('acp'), 'claude-code': backend('claude-code') }
  const deps: RethinkThreadsDeps = {
    harness: () => opts.harness ?? 'devin',
    profiles: () => ({ devin: { adapter: 'devin' }, claude: { adapter: 'claude' } }),
    threads: {
      create(o) {
        const id = `t${++n}`
        threads.set(id, { label: o.label, harness: o.harness, membraneId: o.membraneId })
        calls.push(`thread.create ${o.label} ${o.membraneId} ${o.workspaceIds.join(',')} ${o.harness}`)
        return { id }
      },
      get: (id) => threads.get(id),
      update(id, patch) {
        Object.assign(threads.get(id)!, patch)
        calls.push(`thread.update ${id} ${patch.harness}`)
      }
    },
    workspaceIds: (m) => (m === 'acme' ? ['nope', 'acme-org'] : []),
    orgPath: (id) => (id === 'acme-org' ? '/w/acme' : undefined),
    routing: {
      forKind: (k) => backends[k],
      forSession: (key) => backends[bound[key] ?? 'claude-code'],
      bindThread(r) {
        bound[r.threadKey] = r.backendKind
        calls.push(`bind ${r.threadKey} ${r.backendKind}`)
      }
    },
    boundKind: (id) => bound[id],
    chat: {
      getQueueSnapshot: (id) => queue.filter((q) => q.thread === id),
      cancelQueued(id) {
        calls.push(`cancel ${id}`)
        return true
      }
    },
    log: () => undefined
  }
  return { rt: createRethinkThreads(deps), calls, threads, queue }
}

describe('forge rethink threads', () => {
  it('creates the thread on the rethink harness, in the membrane’s checkout, and resets its session per run', async () => {
    const { rt, calls } = setup()
    const id = await rt.create('acme', 'forge-rethink')
    await rt.fresh(id)
    await rt.fresh(id)
    expect(calls).toEqual([
      'thread.create forge-rethink acme nope,acme-org devin',
      'acp.create t1 devin /w/acme seed=0',
      'bind t1 acp',
      'acp.reset t1',
      'acp.reset t1'
    ])
  })

  it('never resets a chat thread', async () => {
    const { rt, calls, threads } = setup({ bound: { chat: 'acp' } })
    threads.set('chat', { label: 'acme main', harness: 'devin', membraneId: 'acme' })
    await expect(rt.fresh('chat')).rejects.toThrow(/not a forge-rethink thread/)
    await expect(rt.fresh('missing')).rejects.toThrow(/not a forge-rethink thread/)
    expect(calls).toEqual([])
  })

  it('moves a forge-rethink thread from Claude Code to the harness, its history carried over', async () => {
    const { rt, calls, threads } = setup()
    threads.set('old', { label: 'forge-rethink', membraneId: 'acme' })
    await rt.fresh('old')
    expect(calls).toEqual([
      'claude-code.history old',
      'thread.update old devin',
      'acp.create old devin /w/acme seed=1',
      'bind old acp',
      'acp.reset old'
    ])
    expect(threads.get('old')!.harness).toBe('devin')
  })

  it('refuses a rethink harness that cannot run an ACP thread', async () => {
    const { rt } = setup({ harness: 'claude' })
    await expect(rt.create('acme', 'forge-rethink')).rejects.toThrow(/not an ACP harness profile/)
  })

  it('abort cancels the turn and what the chat queue still holds for the thread', async () => {
    const { rt, calls, queue } = setup({ bound: { t9: 'acp' } })
    queue.push(
      { id: 'q1', status: 'sending', thread: 't9' },
      { id: 'q2', status: 'queued', thread: 't9' },
      { id: 'q3', status: 'queued', thread: 'other' }
    )
    await rt.abort('t9')
    expect(calls).toEqual(['cancel q2', 'acp.abort t9'])
  })
})
