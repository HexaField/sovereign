import { describe, it, expect, vi } from 'vitest'
import type { QueuedMessage } from '@sovereign/core'

import { actionableQueueItems as actionableItems, queueDrawerExpanded } from './QueueIndicator.js'

function makeQueueItem(overrides: Partial<QueuedMessage> = {}): QueuedMessage {
  return {
    id: `q-${Math.random().toString(36).slice(2, 8)}`,
    threadId: 'thread-1',
    text: 'test message',
    timestamp: Date.now(),
    status: 'queued',
    attempts: 0,
    ...overrides
  }
}

describe('QueueIndicator — actionable items filter', () => {
  it('includes queued items', () => {
    const items = [makeQueueItem({ status: 'queued' })]
    expect(actionableItems(items)).toHaveLength(1)
  })

  it('includes failed items', () => {
    const items = [makeQueueItem({ status: 'failed', error: 'backend down' })]
    expect(actionableItems(items)).toHaveLength(1)
  })

  it('excludes sending items (transient — only exists during pumpQueue await)', () => {
    const items = [makeQueueItem({ status: 'sending' })]
    expect(actionableItems(items)).toHaveLength(0)
  })

  it('filters a mixed queue correctly', () => {
    const items = [
      makeQueueItem({ status: 'sending', text: 'in-flight' }),
      makeQueueItem({ status: 'queued', text: 'waiting' }),
      makeQueueItem({ status: 'failed', text: 'broken' })
    ]
    const result = actionableItems(items)
    expect(result).toHaveLength(2)
    expect(result.map((m) => m.text)).toEqual(['waiting', 'broken'])
  })

  it('returns empty for an empty queue', () => {
    expect(actionableItems([])).toHaveLength(0)
  })
})

describe('QueueIndicator — expand/collapse logic', () => {
  function createExpandTracker() {
    let expanded = false
    let prevFailed = 0

    function update(queue: QueuedMessage[]): boolean {
      const items = actionableItems(queue)
      expanded = queueDrawerExpanded(expanded, prevFailed, items)
      prevFailed = items.filter((m) => m.status === 'failed').length
      return expanded
    }

    return { update, getExpanded: () => expanded, toggle: () => (expanded = !expanded) }
  }

  it('stays closed for a waiting message, which already shows in the conversation', () => {
    const tracker = createExpandTracker()
    expect(tracker.update([makeQueueItem({ status: 'queued' })])).toBe(false)
    expect(
      tracker.update([makeQueueItem({ status: 'queued', text: 'first' }), makeQueueItem({ text: 'second' })])
    ).toBe(false)
  })

  it('opens when a send fails, to offer retry', () => {
    const tracker = createExpandTracker()
    tracker.update([makeQueueItem({ status: 'queued' })])
    expect(tracker.update([makeQueueItem({ status: 'failed', error: 'backend down' })])).toBe(true)
  })

  it('keeps the state the user chose while the failures stay the same', () => {
    const tracker = createExpandTracker()
    tracker.update([makeQueueItem({ status: 'failed' })])
    tracker.toggle()
    expect(tracker.update([makeQueueItem({ status: 'failed' }), makeQueueItem({ status: 'queued' })])).toBe(false)
  })

  it('closes when the queue empties', () => {
    const tracker = createExpandTracker()
    tracker.update([makeQueueItem({ status: 'failed' })])
    expect(tracker.update([])).toBe(false)
  })
})

describe('QueueIndicator — store integration', () => {
  it('forceSendQueuedMessage calls the correct endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    const { forceSendQueuedMessage } = await import('./store.js')
    forceSendQueuedMessage('queue-item-123')

    expect(fetchMock).toHaveBeenCalledWith('/api/chat/queue/queue-item-123/force-send', { method: 'POST' })

    vi.unstubAllGlobals()
  })

  it('cancelQueuedMessage calls the correct endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    const { cancelQueuedMessage } = await import('./store.js')
    cancelQueuedMessage('queue-item-456')

    expect(fetchMock).toHaveBeenCalledWith('/api/chat/queue/queue-item-456', { method: 'DELETE' })

    vi.unstubAllGlobals()
  })

  it('retryQueuedMessage calls the correct endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    const { retryQueuedMessage } = await import('./store.js')
    retryQueuedMessage('queue-item-789')

    expect(fetchMock).toHaveBeenCalledWith('/api/chat/queue/queue-item-789/retry', { method: 'POST' })

    vi.unstubAllGlobals()
  })
})
