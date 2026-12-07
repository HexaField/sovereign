// The user's own messages that the conversation has not shown yet.
//
// A sent message reaches the conversation as a user turn only when the backend
// accepts it (the chat module's synthetic `chat.turn`). Until then it is either
// on its way to the server (the POST has not answered) or in the server queue,
// waiting for the agent to finish its current turn, or `sending` while a cold
// session starts. All three render here as pending user bubbles at the end of
// the conversation, so a message shows the moment Enter is pressed.
//
// Each local message counts the server's copies of its text (user turns plus
// queue items) when it is sent. Once the server holds one more copy, the server
// copy shows it and the local one goes. Counting instead of comparing times
// keeps this right when the device clock and the server clock differ, and when
// the same text is sent twice.
//
// Pure, so the rules are tested without a DOM or a store.

import type { ParsedTurn, QueuedMessage } from '@sovereign/core'

/** A message this client sent that the server may not show yet. */
export interface OutgoingMessage {
  id: string
  threadKey: string
  text: string
  /** Client time of the send: the pending bubble's timestamp. */
  sentAt: number
  /** The server's copies of `text` (user turns and queue items) when it was sent. */
  baseline: number
}

/** The server's copies of `text` in this thread: its user turns and its queue items. */
export function serverCopies(text: string, turns: ParsedTurn[], queue: QueuedMessage[]): number {
  let n = 0
  for (const t of turns) if (t.role === 'user' && t.content === text) n++
  for (const q of queue) if (q.text === text) n++
  return n
}

/** Whether the server shows `message` now, as a user turn or a queue item. */
export function acknowledged(message: OutgoingMessage, turns: ParsedTurn[], queue: QueuedMessage[]): boolean {
  return serverCopies(message.text, turns, queue) > message.baseline
}

/** Whether a queue item is already in the conversation: the chat module emits its user turn, with the item's own
 *  timestamp, just before the item leaves the queue. */
function inTurns(item: QueuedMessage, turns: ParsedTurn[]): boolean {
  return turns.some((t) => t.role === 'user' && t.content === item.text && t.timestamp === item.timestamp)
}

function pendingTurn(content: string, timestamp: number): ParsedTurn {
  return { role: 'user', content, timestamp, workItems: [], thinkingBlocks: [], pending: true }
}

/**
 * The pending user bubbles to show after `turns`: the server queue's waiting and sending messages, then this
 * client's messages that the server does not show yet. Failed queue items stay in the queue drawer, which has
 * their retry and cancel buttons, and so do Sovereign's own system notices: the user did not send them.
 */
export function pendingUserTurns(
  turns: ParsedTurn[],
  queue: QueuedMessage[],
  outgoing: OutgoingMessage[],
  threadKey: string
): ParsedTurn[] {
  const fromQueue = queue
    .filter((q) => q.status !== 'failed' && q.synthRole !== 'system' && !inTurns(q, turns))
    .map((q) => pendingTurn(q.text, q.timestamp))
  const local = outgoing
    .filter((o) => o.threadKey === threadKey && !acknowledged(o, turns, queue))
    .map((o) => pendingTurn(o.text, o.sentAt))
  return [...fromQueue, ...local]
}
