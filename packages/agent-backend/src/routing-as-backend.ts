// Wraps a RoutingBackend so callers that expect a single `AgentBackend`
// transparently dispatch per-session calls to the correct underlying
// backend.

import type {
  AgentBackend,
  AgentBackendEvents,
  AgentBackendKind,
  ContextBudget,
  ParsedTurn,
  ReasoningEffort,
  SessionKind,
  SessionMeta,
  SessionSummary,
  SubagentSummary
} from '@sovereign/core'
import { DEFAULT_REASONING_EFFORT } from '@sovereign/core'
import type { RoutingBackend } from './factory.js'

/**
 * Returns an `AgentBackend`-shaped object whose session-keyed methods route
 * through `routing.forSession(sessionKey)`. Non-session methods (capabilities,
 * connect, etc.) delegate to the default backend.
 */
export function routingAsBackend(routing: RoutingBackend): AgentBackend {
  function forSession(sessionKey: string): AgentBackend {
    return routing.forSession(sessionKey)
  }

  const def = () => routing.default()
  const KIND: AgentBackendKind = def().kind

  return {
    kind: KIND,
    async connect() {
      await routing.connectAll()
    },
    async disconnect() {
      await routing.disconnectAll()
    },
    status() {
      return def().status()
    },
    async sendMessage(sessionKey, text, attachments) {
      await forSession(sessionKey).sendMessage(sessionKey, text, attachments)
    },
    async appendContext(sessionKey, text) {
      const backend = forSession(sessionKey)
      if (!backend.appendContext) throw new Error(`${backend.kind} cannot take context-only messages`)
      await backend.appendContext(sessionKey, text)
    },
    async abort(sessionKey) {
      await forSession(sessionKey).abort(sessionKey)
    },
    async createSession(label, opts) {
      return await def().createSession(label, opts)
    },
    async getHistory(sessionKey, opts?): Promise<{ turns: ParsedTurn[]; hasMore: boolean; oldestTimestamp?: number }> {
      return await forSession(sessionKey).getHistory(sessionKey, opts)
    },
    async getFullHistory(sessionKey): Promise<ParsedTurn[]> {
      return await forSession(sessionKey).getFullHistory(sessionKey)
    },
    async getArchivedHistory(
      sessionKey,
      opts?
    ): Promise<{ turns: ParsedTurn[]; hasMore: boolean; oldestTimestamp?: number; archiveCount: number }> {
      const b = forSession(sessionKey)
      if (!b.getArchivedHistory) return { turns: [], hasMore: false, archiveCount: 0 }
      return await b.getArchivedHistory(sessionKey, opts)
    },
    on<K extends keyof AgentBackendEvents>(event: K, handler: (data: AgentBackendEvents[K]) => void) {
      routing.on(event, handler)
    },
    off<K extends keyof AgentBackendEvents>(event: K, handler: (data: AgentBackendEvents[K]) => void) {
      routing.off(event, handler)
    },
    async listSessions(filter?: { kind?: SessionKind; parentKey?: string }): Promise<SessionSummary[]> {
      const out: SessionSummary[] = []
      for (const inst of routing.all()) {
        try {
          out.push(...(await inst.backend.listSessions(filter)))
        } catch {
          /* ignore */
        }
      }
      return out
    },
    async listSubagents(parentKey?: string): Promise<SubagentSummary[]> {
      const out: SubagentSummary[] = []
      for (const inst of routing.all()) {
        try {
          out.push(...(await inst.backend.listSubagents(parentKey)))
        } catch {
          /* ignore */
        }
      }
      return out
    },
    async getSessionMeta(sessionKey): Promise<SessionMeta | null> {
      return await forSession(sessionKey).getSessionMeta(sessionKey)
    },
    async setSessionModel(sessionKey, provider, model) {
      await forSession(sessionKey).setSessionModel(sessionKey, provider, model)
    },
    async listAvailableModels() {
      return await def().listAvailableModels()
    },
    async setSessionEffort(sessionKey, effort) {
      const b = forSession(sessionKey)
      if (!b.setSessionEffort) return
      await b.setSessionEffort(sessionKey, effort)
    },
    async listAvailableEfforts(): Promise<{ efforts: ReasoningEffort[]; defaultEffort: ReasoningEffort }> {
      const d = def()
      if (!d.listAvailableEfforts) {
        return { efforts: [], defaultEffort: DEFAULT_REASONING_EFFORT }
      }
      return await d.listAvailableEfforts()
    },
    async getContextBudget(sessionKey): Promise<ContextBudget | null> {
      return await forSession(sessionKey).getContextBudget(sessionKey)
    },
    async getContextManagementStatus(sessionKey) {
      const b = forSession(sessionKey)
      if (!b.getContextManagementStatus) return null
      return await b.getContextManagementStatus(sessionKey)
    },
    async getMcpStatus(sessionKey) {
      const b = forSession(sessionKey)
      if (!b.getMcpStatus) return []
      return await b.getMcpStatus(sessionKey)
    },
    async reconnectMcp(sessionKey) {
      const b = forSession(sessionKey)
      if (!b.reconnectMcp) return { reconnected: [], failed: [] }
      return await b.reconnectMcp(sessionKey)
    },
    async setSessionContextWindow(sessionKey, contextWindow) {
      const b = forSession(sessionKey)
      if (!b.setSessionContextWindow) return
      await b.setSessionContextWindow(sessionKey, contextWindow)
    },
    async spawnSubagent(parentSessionKey, opts) {
      const b = forSession(parentSessionKey)
      if (!b.spawnSubagent) throw new Error(`Backend ${b.kind} does not support spawnSubagent`)
      return await b.spawnSubagent(parentSessionKey, opts)
    },
    async stopSubagent(childKey) {
      const b = forSession(childKey)
      if (!b.stopSubagent) throw new Error(`Backend ${b.kind} does not support stopSubagent`)
      await b.stopSubagent(childKey)
    },
    getDeviceInfo() {
      return def().getDeviceInfo?.() ?? null
    },
    ownsSession(sessionKey) {
      return routing.all().some((inst) => inst.backend.ownsSession?.(sessionKey))
    },
    getSessionFilePath(sessionKey) {
      return forSession(sessionKey).getSessionFilePath?.(sessionKey) ?? null
    },
    async getActivityMap() {
      const merged = new Map<string, number>()
      for (const inst of routing.all()) {
        if (!inst.backend.getActivityMap) continue
        try {
          const m = await inst.backend.getActivityMap()
          for (const [k, v] of m) {
            const prev = merged.get(k) ?? 0
            if (v > prev) merged.set(k, v)
          }
        } catch {
          /* ignore per-backend failure */
        }
      }
      return merged
    }
  }
}
