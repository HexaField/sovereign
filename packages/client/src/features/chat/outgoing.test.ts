import { describe, it, expect } from 'vitest'
import type { ParsedTurn, QueuedMessage } from '@sovereign/core'
import { acknowledged, pendingUserTurns, serverCopies, type OutgoingMessage } from './outgoing.js'

const user = (content: string, timestamp: number): ParsedTurn => ({
  role: 'user',
  content,
  timestamp,
  workItems: [],
  thinkingBlocks: []
})
const reply = (content: string, timestamp: number): ParsedTurn => ({ ...user(content, timestamp), role: 'assistant' })
const queued = (text: string, timestamp: number, status: QueuedMessage['status'] = 'queued'): QueuedMessage => ({
  id: `q-${timestamp}`,
  threadId: 'main',
  text,
  timestamp,
  status
})
const sent = (text: string, baseline = 0, threadKey = 'main'): OutgoingMessage => ({
  id: `out-${text}`,
  threadKey,
  text,
  sentAt: 5_000,
  baseline
})
const shown = (turns: ParsedTurn[]) => turns.map((t) => [t.content, t.pending])

describe('pendingUserTurns: the user sees a message the moment it is sent', () => {
  it("leaves a waiting system notice out: it is not the user's message", () => {
    const notice: QueuedMessage = { ...queued('[Cron] check', 10), synthRole: 'system' }
    expect(pendingUserTurns([], [notice], [], 'main')).toEqual([])
  })

  it('shows a message the server has not answered for yet', () => {
    const turns = [user('hi', 1), reply('hello', 2)]
    expect(shown(pendingUserTurns(turns, [], [sent('next')], 'main'))).toEqual([['next', true]])
  })

  it('shows a message queued behind a busy agent, and while it is sending', () => {
    const queue = [queued('first', 10, 'sending'), queued('second', 11)]
    expect(shown(pendingUserTurns([], queue, [], 'main'))).toEqual([
      ['first', true],
      ['second', true]
    ])
  })

  it('hands the bubble to the queue item when the server queues it, without a copy', () => {
    const local = sent('next')
    const queue = [queued('next', 10)]
    expect(acknowledged(local, [], queue)).toBe(true)
    expect(shown(pendingUserTurns([], queue, [local], 'main'))).toEqual([['next', true]])
  })

  it('shows the message once when its user turn arrives, before the queue item leaves', () => {
    const queue = [queued('next', 10, 'sending')]
    const turns = [user('next', 10)]
    expect(pendingUserTurns(turns, queue, [sent('next')], 'main')).toEqual([])
  })

  it('hands the bubble to a user turn that came straight from the backend', () => {
    expect(pendingUserTurns([user('next', 99)], [], [sent('next')], 'main')).toEqual([])
  })

  it('keeps a repeat of an earlier message on screen until the server holds the repeat', () => {
    const turns = [user('ok', 1), reply('done', 2)]
    const local = sent('ok', serverCopies('ok', turns, []))
    expect(local.baseline).toBe(1)
    expect(shown(pendingUserTurns(turns, [], [local], 'main'))).toEqual([['ok', true]])
    expect(pendingUserTurns([...turns, user('ok', 3)], [], [local], 'main')).toEqual([])
  })

  it('leaves failed sends to the queue drawer, which can retry them', () => {
    expect(pendingUserTurns([], [queued('lost', 10, 'failed')], [], 'main')).toEqual([])
  })

  it("does not show another thread's message", () => {
    expect(pendingUserTurns([], [], [sent('elsewhere', 0, 'other')], 'main')).toEqual([])
  })
})
