// What the chat pane shows, in the full view and in the simple view.
//
// Both views end with the user's pending messages (`outgoing.ts`), so a sent
// message shows at once in either. The simple view shows the open thread's
// simple-conversation entries; while they load it says so, and when the
// thread has none (no backfill, a failed fetch) it shows the full
// conversation rather than claiming the thread is empty.
//
// Pure, so the rules are tested without a DOM or a store.

import type { ParsedTurn, QueuedMessage } from '@sovereign/core'
import type { ChatMessage } from './types.js'
import type { HistoryState } from './store.js'
import type { SimpleConversationEntry } from './simple-conversation-store.js'
import { pendingUserTurns, type OutgoingMessage } from './outgoing.js'

export interface PaneInput {
  turns: ParsedTurn[]
  queue: QueuedMessage[]
  outgoing: OutgoingMessage[]
  threadKey: string
  historyState: HistoryState
  simple: boolean
  simpleEntries: SimpleConversationEntry[]
  simpleLoading: boolean
}

export interface PaneMessages {
  messages: ChatMessage[]
  historyState: HistoryState
}

// One message object per turn and per entry. The list is keyed by object, so a
// new object for an unchanged turn would mount its bubble again and close its
// open work section each time the queue or a pending message changes.
export const messageOf = new WeakMap<ParsedTurn | SimpleConversationEntry, ChatMessage>()

function kept<K extends ParsedTurn | SimpleConversationEntry>(key: K, make: (key: K) => ChatMessage): ChatMessage {
  let message = messageOf.get(key)
  if (!message) messageOf.set(key, (message = make(key)))
  return message
}

const turnMessage = (turn: ParsedTurn): ChatMessage => ({ turn, pending: turn.pending })

/** A simple-conversation entry as a chat message. */
export function simpleEntryMessage(entry: SimpleConversationEntry): ChatMessage {
  return {
    turn: {
      role: entry.role === 'hex' ? 'assistant' : 'user',
      content: entry.text,
      timestamp: new Date(entry.timestamp).getTime(),
      workItems: [],
      thinkingBlocks: [],
      origin: entry.modality !== 'text' ? { modality: entry.modality } : undefined
    }
  }
}

export function paneMessages(input: PaneInput): PaneMessages {
  const pending = pendingUserTurns(input.turns, input.queue, input.outgoing, input.threadKey).map(
    (turn): ChatMessage => ({ turn, pending: true })
  )
  const full = (): PaneMessages => ({
    messages: [...input.turns.map((t) => kept(t, turnMessage)), ...pending],
    historyState: input.historyState
  })
  if (!input.simple) return full()
  if (input.simpleLoading) return { messages: pending, historyState: 'loading' }
  if (input.simpleEntries.length === 0) return full()
  const entries = input.simpleEntries.map((e) => kept(e, simpleEntryMessage))
  return { messages: [...entries, ...pending], historyState: 'loaded' }
}
