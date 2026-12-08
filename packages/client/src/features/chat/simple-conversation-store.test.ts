import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createSignal } from 'solid-js'
import {
  initSimpleConversationStore,
  simpleConversationEntries,
  simpleConversationLoading,
  toggleSimpleView,
  showSimpleView,
  type SimpleConversationEntry
} from './simple-conversation-store.js'

const entry = (text: string, timestamp: string): SimpleConversationEntry => ({
  role: 'user',
  text,
  modality: 'text',
  timestamp
})

function createMockWs() {
  const handlers = new Map<string, (msg: any) => void>()
  return {
    on(type: string, handler: (msg: any) => void) {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    },
    emit(type: string, msg: any) {
      handlers.get(type)?.(msg)
    }
  }
}

describe('the simple view across a thread switch', () => {
  let answers: Map<string, (entries: SimpleConversationEntry[]) => void>
  let key: ReturnType<typeof createSignal<string>>
  let ws: ReturnType<typeof createMockWs>
  let cleanup: () => void

  beforeEach(() => {
    vi.useFakeTimers()
    answers = new Map()
    vi.stubGlobal('fetch', (url: string) => {
      const thread = /\/api\/threads\/([^/]+)\/simple-conversation$/.exec(url)![1]
      return new Promise<Response>((resolve) =>
        answers.set(thread, (entries) => resolve(new Response(JSON.stringify({ entries }))))
      )
    })
    key = createSignal('alpha')
    ws = createMockWs()
    cleanup = initSimpleConversationStore(ws as any, key[0])
    if (!showSimpleView()) toggleSimpleView()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('loads, then shows the open thread', async () => {
    expect(simpleConversationLoading()).toBe(true)
    answers.get('alpha')!([entry('alpha says', '2026-01-01T00:00:01Z')])
    await vi.advanceTimersByTimeAsync(0)
    expect(simpleConversationLoading()).toBe(false)
    expect(simpleConversationEntries().map((e) => e.text)).toEqual(['alpha says'])
  })

  it("never shows the last thread's entries in the next one, even before the poll notices the switch", async () => {
    answers.get('alpha')!([entry('alpha says', '2026-01-01T00:00:01Z')])
    await vi.advanceTimersByTimeAsync(0)

    key[1]('beta')
    expect(simpleConversationEntries()).toEqual([])
    expect(simpleConversationLoading()).toBe(true)

    await vi.advanceTimersByTimeAsync(200)
    answers.get('beta')!([entry('beta says', '2026-01-01T00:00:02Z')])
    await vi.advanceTimersByTimeAsync(0)
    expect(simpleConversationEntries().map((e) => e.text)).toEqual(['beta says'])
  })

  it('ignores a late answer for a thread the user has left', async () => {
    key[1]('beta')
    await vi.advanceTimersByTimeAsync(200)
    answers.get('alpha')!([entry('alpha says', '2026-01-01T00:00:01Z')])
    await vi.advanceTimersByTimeAsync(0)
    expect(simpleConversationEntries()).toEqual([])
    expect(simpleConversationLoading()).toBe(true)
  })

  it("keeps a live entry that arrives before the thread's fetch answers", async () => {
    ws.emit('chat.simple-conversation', { threadId: 'alpha', entry: entry('live', '2026-01-01T00:00:05Z') })
    answers.get('alpha')!([entry('older', '2026-01-01T00:00:01Z')])
    await vi.advanceTimersByTimeAsync(0)
    expect(simpleConversationEntries().map((e) => e.text)).toEqual(['older', 'live'])
  })
})
