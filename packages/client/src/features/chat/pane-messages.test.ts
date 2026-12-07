import { describe, it, expect } from 'vitest'
import type { ParsedTurn } from '@sovereign/core'
import { paneMessages, type PaneInput } from './pane-messages.js'
import { chatPaneState } from './ChatView.js'

const user = (content: string, timestamp: number): ParsedTurn => ({
  role: 'user',
  content,
  timestamp,
  workItems: [],
  thinkingBlocks: []
})

const base: PaneInput = {
  turns: [],
  queue: [],
  outgoing: [],
  threadKey: 'main',
  historyState: 'loaded',
  simple: false,
  simpleEntries: [],
  simpleLoading: false
}
const local = { id: 'out-1', threadKey: 'main', text: 'just sent', sentAt: 9, baseline: 0 }
const texts = (input: PaneInput) => paneMessages(input).messages.map((m) => [m.turn.content, !!m.pending])

describe('what the chat pane shows', () => {
  // The list is keyed by object: a new object mounts the bubble again and closes its open work section.
  it('keeps the message of an unchanged turn or entry when a message is sent', () => {
    const turns = [user('hi', 1)]
    const simpleEntries = [{ role: 'user' as const, text: 'hi', modality: 'text', timestamp: '2026-01-01T00:00:00Z' }]
    for (const view of [
      { ...base, turns },
      { ...base, turns, simple: true, simpleEntries }
    ]) {
      const before = paneMessages(view).messages[0]
      expect(paneMessages({ ...view, outgoing: [local] }).messages[0]).toBe(before)
    }
  })

  it('says the conversation is loading, not empty, while its history loads', () => {
    const pane = paneMessages({ ...base, historyState: 'loading' })
    expect(chatPaneState(pane.messages, pane.historyState)).toBe('loading')
  })

  it('offers to start a conversation only when the thread has none', () => {
    const pane = paneMessages(base)
    expect(chatPaneState(pane.messages, pane.historyState)).toBe('empty')
  })

  it('says when the history could not be loaded', () => {
    expect(chatPaneState([], 'failed')).toBe('failed')
  })

  it('shows the history as soon as it has messages', () => {
    const pane = paneMessages({ ...base, turns: [user('hi', 1)], historyState: 'loading' })
    expect(chatPaneState(pane.messages, pane.historyState)).toBe('messages')
  })

  it('shows a just-sent message in the full view, after the history', () => {
    expect(texts({ ...base, turns: [user('hi', 1)], outgoing: [local] })).toEqual([
      ['hi', false],
      ['just sent', true]
    ])
  })

  it('shows a just-sent message in the simple view', () => {
    const entries = [{ role: 'hex' as const, text: 'hello', modality: 'text', timestamp: '2026-01-01T00:00:00Z' }]
    expect(texts({ ...base, simple: true, simpleEntries: entries, outgoing: [local] })).toEqual([
      ['hello', false],
      ['just sent', true]
    ])
  })

  it('says the simple view is loading, and still shows a just-sent message', () => {
    const pane = paneMessages({ ...base, simple: true, simpleLoading: true, outgoing: [local] })
    expect(pane.historyState).toBe('loading')
    expect(pane.messages.map((m) => m.turn.content)).toEqual(['just sent'])
  })

  it('shows the full conversation when the simple view has nothing for a thread with history', () => {
    expect(texts({ ...base, simple: true, turns: [user('hi', 1)] })).toEqual([['hi', false]])
  })
})
