// The Forge rethink runner's thread side (`RethinkRunnerDeps['threads']`
// create / fresh / abort): a membrane's forge-rethink thread runs on the
// `forge.rethink.harness` profile (default `devin`) through the ACP thread
// backend, which gives it its own rules, the forge tools only and a deny list
// the CLI enforces (agent-backend harness/forge-rethink.ts).
//
// - create: a new thread of the membrane, bound to that harness, in the
//   membrane's first checkout (the org path of its first workspace).
// - fresh: the next turn runs in a new backend session. Refuses any thread not
//   labelled forge-rethink: a chat thread is never reset. A forge-rethink thread
//   from before (Claude Code) moves to the harness first, its history carried
//   over; nothing is deleted.
// - abort: cancel the turn and what the chat queue still holds for the thread.

import { threadBackendKindFor, type AgentBackend, type AgentBackendKind, type ParsedTurn } from '@sovereign/core'
import { RETHINK_THREAD_LABEL } from '@sovereign/work-graph'

export interface RethinkThreadsDeps {
  /** `forge.rethink.harness`, read per call. */
  harness(): string
  /** `agentBackend.harnesses`, read per call. */
  profiles(): Record<string, { adapter: string }>
  threads: {
    create(opts: { label: string; membraneId: string; workspaceIds: string[]; harness: string }): { id: string }
    get(id: string): { label: string; harness?: string; membraneId?: string } | undefined
    update(id: string, patch: { harness: string }): unknown
  }
  /** The membrane's workspace ids, and an org's checkout path. */
  workspaceIds(membrane: string): string[]
  orgPath(orgId: string): string | undefined
  routing: {
    forKind(kind: AgentBackendKind): AgentBackend | undefined
    forSession(sessionKey: string): AgentBackend
    bindThread(record: { threadKey: string; sessionKey: string; backendKind: AgentBackendKind }): unknown
  }
  /** The backend kind the thread is bound to now, if any. */
  boundKind(threadId: string): string | undefined
  chat: {
    getQueueSnapshot(threadId: string): Array<{ id: string; status: string }>
    cancelQueued(id: string): boolean
  }
  log?: (msg: string) => void
}

export function createRethinkThreads(deps: RethinkThreadsDeps) {
  const log = deps.log ?? ((m: string) => console.warn(`[forge] ${m}`))

  function acp(): { harness: string; backend: AgentBackend } {
    const harness = deps.harness()
    const kind = threadBackendKindFor(deps.profiles()[harness])
    if (kind !== 'acp') throw new Error(`forge.rethink.harness "${harness}" is not an ACP harness profile`)
    const backend = deps.routing.forKind('acp')
    if (!backend?.resetSession) throw new Error('the ACP thread backend is not enabled')
    return { harness, backend }
  }

  function cwdOf(membrane: string): string | undefined {
    for (const id of deps.workspaceIds(membrane)) {
      const p = deps.orgPath(id)
      if (p) return p
    }
    return undefined
  }

  async function bind(threadId: string, label: string, membrane: string | undefined, seed: ParsedTurn[]) {
    const { harness, backend } = acp()
    const cwd = membrane ? cwdOf(membrane) : undefined
    await backend.createSession(label, {
      threadKey: threadId,
      kind: 'thread',
      harness,
      ...(cwd ? { cwd } : {}),
      ...(seed.length ? { seedHistory: seed } : {})
    })
    deps.routing.bindThread({ threadKey: threadId, sessionKey: threadId, backendKind: 'acp' })
  }

  return {
    async create(membrane: string, label: string): Promise<string> {
      const { harness } = acp()
      const id = deps.threads.create({
        label,
        membraneId: membrane,
        workspaceIds: deps.workspaceIds(membrane),
        harness
      }).id
      await bind(id, label, membrane, [])
      return id
    },

    async fresh(threadId: string): Promise<void> {
      const t = deps.threads.get(threadId)
      if (!t || t.label !== RETHINK_THREAD_LABEL) throw new Error(`thread ${threadId} is not a forge-rethink thread`)
      const { harness, backend } = acp()
      if (deps.boundKind(threadId) !== 'acp' || t.harness !== harness) {
        // A thread from before (Claude Code), or another profile: move it, its history kept.
        let seed: ParsedTurn[] = []
        if (deps.boundKind(threadId) !== 'acp') {
          try {
            seed = await deps.routing.forSession(threadId).getFullHistory(threadId)
          } catch (err) {
            log(`rethink thread ${threadId}: no history to carry over: ${(err as Error).message}`)
          }
        }
        deps.threads.update(threadId, { harness })
        await bind(threadId, t.label, t.membraneId, seed)
      }
      await backend.resetSession!(threadId)
    },

    async abort(threadId: string): Promise<void> {
      for (const q of deps.chat.getQueueSnapshot(threadId)) if (q.status === 'queued') deps.chat.cancelQueued(q.id)
      await deps.routing.forSession(threadId).abort(threadId)
    }
  }
}
