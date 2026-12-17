import type { EventBus } from '@sovereign/core'
import { parseAd4mCreate, type AuthoredStore } from './authored.js'

/** Most unanswered tool calls kept: a call whose result never comes would otherwise stay for good. */
const MAX_PENDING = 500

interface WorkPayload {
  sessionKey?: string
  threadId?: string
  work?: { type?: string; name?: string; input?: string; output?: string; toolCallId?: string }
}

/**
 * Record who wrote what: every thread's tool call that creates a message through an
 * `mcp__ad4m__*_create` tool goes into `store` with the thread, once its result shows the new
 * instance. The source is the `chat.work` bus event, which every harness (Claude Code,
 * local-llm, the CLI harnesses) emits through the chat module as a `tool_call` and, once the
 * tool ends, a `tool_result` that shares its `toolCallId` (the result names no tool).
 * Returns the unsubscribe.
 */
export function startAuthoredRecorder(bus: EventBus, store: AuthoredStore, now: () => number = Date.now): () => void {
  const pending = new Map<string, { threadId: string; name: string; input: string }>()
  return bus.on('chat.work', (event) => {
    const p = event.payload as WorkPayload
    const work = p?.work
    const id = work?.toolCallId
    if (!work || !id) return
    if (work.type === 'tool_call') {
      // Only the AD4M tools are worth holding on to.
      if (!work.name || !/^(?:mcp__)?ad4m__/.test(work.name)) return
      const threadId = p.threadId ?? threadOfKey(p.sessionKey)
      if (!threadId) return
      pending.set(id, { threadId, name: work.name, input: work.input ?? '' })
      if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value as string)
    } else if (work.type === 'tool_result') {
      const call = pending.get(id)
      if (!call) return
      pending.delete(id)
      const created = parseAd4mCreate(call.name, call.input, work.output ?? '')
      if (!created) return
      store.record({ threadId: call.threadId, ...created, at: now() })
    }
  })
}

/** A session key's thread: bare keys are the thread id, legacy ones read `agent:main:thread:<id>`. */
function threadOfKey(key: string | undefined): string | undefined {
  if (!key) return undefined
  return key.includes(':thread:') ? key.split(':thread:').pop() : key
}
