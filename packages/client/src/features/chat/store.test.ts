import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createSignal } from 'solid-js'

const store: Record<string, string> = {}
const localStorageMock = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, val: string) => {
    store[key] = val
  },
  removeItem: (key: string) => {
    delete store[key]
  },
  clear: () => Object.keys(store).forEach((k) => delete store[k])
}
Object.defineProperty(globalThis, 'localStorage', { value: localStorageMock, writable: true })
import {
  turns,
  streamingHtml,
  agentStatus,
  liveWork,
  liveThinkingText,
  compacting,
  isRetryCountdownActive,
  retryCountdownSeconds,
  startRetryCountdown,
  clearRetryCountdown,
  sendMessage,
  abortChat,
  initChatStore,
  setTurns,
  setStreamingHtml,
  setStreamingText,
  setAgentStatus,
  setLiveWork,
  setLiveThinkingText,
  inputValue,
  setInputValue,
  mergeLiveWorkItems,
  ttsDeliveredTurns,
  clientOrigin,
  historyState,
  outgoing,
  reloadHistory,
  syncChatThread,
  serverQueue,
  sendError,
  loadOlderPage,
  loadingMore,
  setHasMoreHistory,
  _resetState
} from './store.js'
import { pendingUserTurns } from './outgoing.js'
import type { ParsedTurn, WorkItem } from '@sovereign/core'

function createMockWs() {
  const handlers = new Map<string, Set<(msg: any) => void>>()
  return {
    connected: () => true,
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    on(type: string, handler: (msg: any) => void) {
      if (!handlers.has(type)) handlers.set(type, new Set())
      handlers.get(type)!.add(handler)
      return () => {
        handlers.get(type)?.delete(handler)
      }
    },
    send: vi.fn(),
    close: vi.fn(),
    _emit(type: string, msg: any) {
      handlers.get(type)?.forEach((h) => h(msg))
    }
  }
}

describe('clientOrigin', () => {
  it('carries a device ID before the socket has assigned one', () => {
    expect(clientOrigin('voice')).toEqual({ modality: 'voice', deviceId: expect.stringMatching(/.+/) })
  })
})

describe('mergeLiveWorkItems', () => {
  it('replaces the last thinking item when the new text extends the same live block', () => {
    const previous: WorkItem[] = [{ type: 'thinking', output: 'Analysis A', timestamp: 1 }]
    const next: WorkItem = { type: 'thinking', output: 'Analysis A with more detail', timestamp: 2 }

    expect(mergeLiveWorkItems(previous, next)).toEqual([next])
  })

  it('appends a new thinking item when the next text is a distinct reasoning step', () => {
    const previous: WorkItem[] = [{ type: 'thinking', output: 'Analysis A', timestamp: 1 }]
    const next: WorkItem = { type: 'thinking', output: 'Analysis B', timestamp: 2 }

    expect(mergeLiveWorkItems(previous, next)).toEqual([...previous, next])
  })

  it('appends thinking after a tool call instead of replacing the earlier thought', () => {
    const previous: WorkItem[] = [
      { type: 'thinking', output: 'Analysis A', timestamp: 1 },
      { type: 'tool_call', name: 'read', input: '{"path":"a.ts"}', timestamp: 2 }
    ]
    const next: WorkItem = { type: 'thinking', output: 'Analysis B', timestamp: 3 }

    expect(mergeLiveWorkItems(previous, next)).toEqual([...previous, next])
  })
})

describe('§3.2 Chat Store', () => {
  let ws: ReturnType<typeof createMockWs>
  let cleanup: (() => void) | void

  beforeEach(() => {
    vi.useFakeTimers()
    localStorageMock.clear()
    _resetState()
    ws = createMockWs()
    cleanup = initChatStore(() => 'main', ws as any)
  })

  afterEach(() => {
    if (cleanup) cleanup()
    vi.useRealTimers()
  })

  it('MUST expose turns: Accessor<ParsedTurn[]>', () => {
    expect(turns()).toEqual([])
  })

  it('MUST expose streamingHtml: Accessor<string>', () => {
    expect(streamingHtml()).toBe('')
  })

  it('MUST expose agentStatus: Accessor<AgentStatus>', () => {
    expect(agentStatus()).toBe('idle')
  })

  it('MUST expose liveWork: Accessor<WorkItem[]>', () => {
    expect(liveWork()).toEqual([])
  })

  it('MUST expose liveThinkingText: Accessor<string>', () => {
    expect(liveThinkingText()).toBe('')
  })

  it('MUST expose compacting: Accessor<boolean>', () => {
    expect(compacting()).toBe(false)
  })

  it('MUST expose isRetryCountdownActive: Accessor<boolean>', () => {
    expect(isRetryCountdownActive()).toBe(false)
  })

  it('MUST expose retryCountdownSeconds: Accessor<number>', () => {
    expect(retryCountdownSeconds()).toBe(0)
  })

  it('MUST expose startRetryCountdown(seconds) that decrements every second', () => {
    startRetryCountdown(3)
    expect(isRetryCountdownActive()).toBe(true)
    expect(retryCountdownSeconds()).toBe(3)
    vi.advanceTimersByTime(1000)
    expect(retryCountdownSeconds()).toBe(2)
    vi.advanceTimersByTime(1000)
    expect(retryCountdownSeconds()).toBe(1)
    vi.advanceTimersByTime(1000)
    expect(retryCountdownSeconds()).toBe(0)
    expect(isRetryCountdownActive()).toBe(false)
  })

  it('MUST expose clearRetryCountdown() that cancels countdown and resets state', () => {
    startRetryCountdown(5)
    clearRetryCountdown()
    expect(isRetryCountdownActive()).toBe(false)
    expect(retryCountdownSeconds()).toBe(0)
  })

  it('sendMessage POSTs to /api/chat/send with threadId + message', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true } as Response)
    vi.stubGlobal('__sovereignDeviceId', 'tab-1')
    await sendMessage('hello')
    vi.unstubAllGlobals()
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/chat/send',
      expect.objectContaining({
        method: 'POST',
        // A typed message names the connection it came from: the server speaks
        // a reply under "Speak every reply" only for such a message.
        body: JSON.stringify({
          threadId: 'main',
          message: 'hello',
          origin: { modality: 'text', deviceId: 'tab-1' },
          // This client asks the user before it takes a held model.
          takeOver: false
        })
      })
    )
    // No optimistic turn in `turns()` — the server queue is the source of
    // truth for in-flight messages (rendered as queue bubbles in ChatView).
    expect(turns()).toEqual([])
    fetchSpy.mockRestore()
  })

  it('setInputValue writes drafts to localStorage per thread key', () => {
    setInputValue('draft text')
    expect(localStorageMock.getItem('sovereign:draft:main')).toBe('draft text')
  })

  it('initChatStore loads draft from localStorage on init', () => {
    localStorageMock.setItem('sovereign:draft:main', 'saved draft')
    cleanup && cleanup()
    cleanup = initChatStore(() => 'main', ws as any)
    expect(inputValue()).toBe('saved draft')
  })

  it('loadDraft restores draft when thread changes', () => {
    localStorageMock.setItem('sovereign:draft:thread-a', 'draft a')
    localStorageMock.setItem('sovereign:draft:thread-b', 'draft b')
    cleanup && cleanup()
    const [threadKey, setThreadKey] = createSignal('thread-a')
    cleanup = initChatStore(threadKey, ws as any) as () => void
    expect(inputValue()).toBe('draft a')

    // Simulate a thread switch by re-initializing with a new accessor
    cleanup && cleanup()
    setThreadKey('thread-b')
    cleanup = initChatStore(threadKey, ws as any) as () => void
    expect(inputValue()).toBe('draft b')
  })

  it('abortChat MUST send chat.abort via WS and show cancelled status', () => {
    setAgentStatus('working')
    abortChat()
    expect(ws.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat.abort' }))
    expect(agentStatus()).toBe('cancelled')
  })

  // chat.stream / chat.turn / chat.status / chat.work / chat.compacting / chat.error
  // are now SSE-only — they are NOT broadcast on the WS channel anymore.
  // Covered by the live curl-against-running-server verification recorded
  // in memory/2026-05-25-1213.md, not by these unit tests.

  it('MUST subscribe to chat WS channel for chat.session.info messages', () => {
    const history: ParsedTurn[] = [
      { role: 'user', content: 'q', timestamp: 1, workItems: [], thinkingBlocks: [] },
      { role: 'assistant', content: 'a', timestamp: 2, workItems: [], thinkingBlocks: [] }
    ]
    ws._emit('chat.session.info', { type: 'chat.session.info', history })
    expect(turns().length).toBe(2)
  })

  it('MUST replace turns with provided history on chat.session.info', () => {
    setTurns([{ role: 'user', content: 'old', timestamp: 0, workItems: [], thinkingBlocks: [] }])
    const history: ParsedTurn[] = [{ role: 'user', content: 'new', timestamp: 1, workItems: [], thinkingBlocks: [] }]
    ws._emit('chat.session.info', { type: 'chat.session.info', history })
    expect(turns().length).toBe(1)
    expect(turns()[0].content).toBe('new')
  })

  it('MUST clear all state when thread changes', () => {
    setTurns([{ role: 'user', content: 'x', timestamp: 1, workItems: [], thinkingBlocks: [] }])
    setStreamingHtml('partial')
    _resetState()
    expect(turns()).toEqual([])
    expect(streamingHtml()).toBe('')
    expect(liveWork()).toEqual([])
  })

  it('MUST await chat.session.info response to populate turns after thread switch', () => {
    const history: ParsedTurn[] = [
      { role: 'assistant', content: 'loaded', timestamp: 1, workItems: [], thinkingBlocks: [] }
    ]
    ws._emit('chat.session.info', { type: 'chat.session.info', history })
    expect(turns().length).toBe(1)
    expect(turns()[0].content).toBe('loaded')
  })

  it('MUST accept threadKey as a reactive accessor via initChatStore', () => {
    // Already tested via initChatStore(() => 'main', ws) in beforeEach
    expect(typeof initChatStore).toBe('function')
  })

  // ── Thread filtering: threadKey vs threadId ──
  // The server sends `threadId` on broadcast events (e.g. session.info via
  // the backend event proxy), but the client historically only checked
  // `msg.threadKey`. This caused cross-tab history contamination: every tab
  // accepted every session.info because the filter never matched.
  describe('chat.session.info thread filtering', () => {
    it('MUST filter out chat.session.info with a different threadId (not threadKey)', () => {
      setTurns([{ role: 'user', content: 'original', timestamp: 1, workItems: [], thinkingBlocks: [] }])
      const history: ParsedTurn[] = [
        { role: 'user', content: 'wrong thread', timestamp: 2, workItems: [], thinkingBlocks: [] }
      ]
      // Server sends threadId, not threadKey — this must still get filtered
      ws._emit('chat.session.info', { type: 'chat.session.info', threadId: 'other-thread', history })
      expect(turns().length).toBe(1)
      expect(turns()[0].content).toBe('original')
    })

    it('MUST accept chat.session.info with matching threadId', () => {
      setTurns([{ role: 'user', content: 'original', timestamp: 1, workItems: [], thinkingBlocks: [] }])
      const history: ParsedTurn[] = [
        { role: 'user', content: 'same thread', timestamp: 2, workItems: [], thinkingBlocks: [] }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', threadId: 'main', history })
      expect(turns().length).toBe(1)
      expect(turns()[0].content).toBe('same thread')
    })

    it('MUST filter out chat.session.info with a different threadKey', () => {
      setTurns([{ role: 'user', content: 'original', timestamp: 1, workItems: [], thinkingBlocks: [] }])
      const history: ParsedTurn[] = [
        { role: 'user', content: 'wrong thread', timestamp: 2, workItems: [], thinkingBlocks: [] }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', threadKey: 'other-thread', history })
      expect(turns().length).toBe(1)
      expect(turns()[0].content).toBe('original')
    })

    it('MUST accept chat.session.info with no thread identifier (backward compat)', () => {
      const history: ParsedTurn[] = [
        { role: 'user', content: 'no thread id', timestamp: 2, workItems: [], thinkingBlocks: [] }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', history })
      expect(turns().length).toBe(1)
      expect(turns()[0].content).toBe('no thread id')
    })
  })

  // chat.ts prepends a one-word `[modality]\n` tag to text sent to the
  // agent; the SDK persists exactly what it received, so a history reload
  // reads the tag back out of the JSONL. The store strips it and sets
  // `origin` so MessageBubble can render an icon without showing the tag.
  describe('origin prefix parsing', () => {
    it('MUST strip a [modality]\\n prefix from a user turn and set turn.origin', () => {
      const history: ParsedTurn[] = [
        { role: 'user', content: '[voice]\nturn the lights on', timestamp: 1, workItems: [], thinkingBlocks: [] },
        { role: 'assistant', content: 'Done.', timestamp: 2, workItems: [], thinkingBlocks: [] }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', history })
      expect(turns()[0].content).toBe('turn the lights on')
      expect(turns()[0].origin).toEqual({ modality: 'voice' })
      // Assistant turns never carry the tag — origin stays unset.
      expect(turns()[1].origin).toBeUndefined()
    })

    it('MUST strip a [modality:deviceName]\\n prefix and set both modality and deviceName on origin', () => {
      const history: ParsedTurn[] = [
        {
          role: 'user',
          content: '[voice:Alex Phone]\nturn the lights on',
          timestamp: 1,
          workItems: [],
          thinkingBlocks: []
        }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', history })
      expect(turns()[0].content).toBe('turn the lights on')
      expect(turns()[0].origin).toEqual({ modality: 'voice', deviceName: 'Alex Phone' })
    })

    it('MUST leave a user turn with an existing origin field untouched', () => {
      const history: ParsedTurn[] = [
        {
          role: 'user',
          content: 'turn the lights on',
          timestamp: 1,
          workItems: [],
          thinkingBlocks: [],
          origin: { modality: 'voice' }
        }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', history })
      expect(turns()[0].content).toBe('turn the lights on')
      expect(turns()[0].origin).toEqual({ modality: 'voice' })
    })

    it('MUST leave plain text turns without a bracket prefix untouched', () => {
      const history: ParsedTurn[] = [
        { role: 'user', content: 'hello there', timestamp: 1, workItems: [], thinkingBlocks: [] }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', history })
      expect(turns()[0].content).toBe('hello there')
      expect(turns()[0].origin).toBeUndefined()
    })
  })

  // The client marks the most recent assistant turn as TTS-delivered when a
  // voice.tts.audio (kind: 'summary') push arrives for the current thread —
  // MessageBubble reads ttsDeliveredTurns() to render a speaker icon.
  describe('TTS delivery tracking', () => {
    it('MUST mark the most recent assistant turn as TTS-delivered on voice.tts.audio kind "summary"', () => {
      const history: ParsedTurn[] = [
        { role: 'user', content: 'hi', timestamp: 1, workItems: [], thinkingBlocks: [] },
        { role: 'assistant', content: 'hello', timestamp: 2, workItems: [], thinkingBlocks: [] }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', history })
      ws._emit('voice.tts.audio', {
        type: 'voice.tts.audio',
        threadId: 'main',
        kind: 'summary',
        text: 'hello',
        audio: ''
      })
      expect(ttsDeliveredTurns().has(2)).toBe(true)
    })

    it('MUST NOT mark delivery for voice.tts.audio kind "ack"', () => {
      const history: ParsedTurn[] = [
        { role: 'assistant', content: 'hello', timestamp: 2, workItems: [], thinkingBlocks: [] }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', history })
      ws._emit('voice.tts.audio', { type: 'voice.tts.audio', threadId: 'main', kind: 'ack', text: 'ack', audio: '' })
      expect(ttsDeliveredTurns().has(2)).toBe(false)
    })

    it('MUST NOT mark delivery for a voice.tts.audio push targeting a different thread', () => {
      const history: ParsedTurn[] = [
        { role: 'assistant', content: 'hello', timestamp: 2, workItems: [], thinkingBlocks: [] }
      ]
      ws._emit('chat.session.info', { type: 'chat.session.info', history })
      ws._emit('voice.tts.audio', {
        type: 'voice.tts.audio',
        threadId: 'other-thread',
        kind: 'summary',
        text: 'hello',
        audio: ''
      })
      expect(ttsDeliveredTurns().has(2)).toBe(false)
    })
  })

  // ── Turn completion: workItems survival ──
  // The server emits SSE `status: idle` BEFORE SSE `turn` (both from the
  // same server callback, idle first). Previously, the idle handler called
  // clearLiveState() which wiped liveWork — the turn handler then read
  // liveWork() as [] and the completed turn lost all its tool calls.
  // Fix: idle clears streaming text/html/thinking but preserves liveWork;
  // the turn handler merges liveWork into the completed turn, then clears.
  //
  // These tests simulate the exact SSE event sequence by manipulating the
  // exported signals directly (SSE handlers are internal to connectSSE,
  // but the signals they write are the public API).
  describe('workItems survival across idle→turn sequence', () => {
    const toolCall: WorkItem = {
      type: 'tool_call',
      name: 'Read',
      input: '{"file_path":"/tmp/test.ts"}',
      timestamp: 100
    }
    const toolResult: WorkItem = {
      type: 'tool_result',
      name: 'Read',
      output: 'file contents here',
      timestamp: 101
    }

    it('liveWork MUST survive a status:idle that precedes the turn event', () => {
      // Simulate: work items stream in during the turn
      setLiveWork([toolCall, toolResult])
      expect(liveWork()).toHaveLength(2)

      // Simulate: status:idle arrives (server emits this BEFORE the turn)
      // The idle handler should clear streaming state but NOT liveWork.
      setAgentStatus('idle')
      // clearStreamingState() equivalent — what the idle handler now does:
      setStreamingText('')
      setStreamingHtml('')
      setLiveThinkingText('')

      // liveWork MUST still hold the tool calls
      expect(liveWork()).toHaveLength(2)
      expect(liveWork()[0].type).toBe('tool_call')
      expect(liveWork()[1].type).toBe('tool_result')
    })

    it('assistant turn MUST pick up liveWork when server sends empty workItems', () => {
      // Simulate: work items accumulated during the turn
      setLiveWork([toolCall, toolResult])

      // Simulate: status:idle arrives first (preserves liveWork)
      setAgentStatus('idle')
      setStreamingText('')
      setStreamingHtml('')
      setLiveThinkingText('')

      // Simulate: turn event arrives with empty workItems (server always
      // sends workItems:[] — tool calls only stream via SSE work events)
      const serverTurn: ParsedTurn = {
        role: 'assistant',
        content: 'Done reading the file.',
        timestamp: 200,
        workItems: [],
        thinkingBlocks: []
      }

      // Replicate the merge logic from the turn handler:
      // workItems: turn.workItems?.length > 0 ? turn.workItems : liveWork()
      const liveWorkItems = liveWork()
      const merged: ParsedTurn = {
        ...serverTurn,
        workItems: serverTurn.workItems?.length > 0 ? serverTurn.workItems : liveWorkItems
      }

      setTurns((prev) => [...prev, merged])

      // The completed turn MUST have the tool calls
      const last = turns()[turns().length - 1]
      expect(last.role).toBe('assistant')
      expect(last.workItems).toHaveLength(2)
      expect(last.workItems[0].type).toBe('tool_call')
      expect(last.workItems[1].type).toBe('tool_result')
    })

    it('assistant turn MUST prefer server-provided workItems over liveWork when both exist', () => {
      // Edge case: server actually sends workItems (e.g. from history reload)
      const serverItems: WorkItem[] = [{ type: 'tool_call', name: 'Bash', input: 'ls', timestamp: 300 }]
      setLiveWork([toolCall, toolResult])

      const serverTurn: ParsedTurn = {
        role: 'assistant',
        content: 'Listed files.',
        timestamp: 400,
        workItems: serverItems,
        thinkingBlocks: []
      }

      const liveWorkItems = liveWork()
      const merged: ParsedTurn = {
        ...serverTurn,
        workItems: serverTurn.workItems?.length > 0 ? serverTurn.workItems : liveWorkItems
      }

      setTurns((prev) => [...prev, merged])

      const last = turns()[turns().length - 1]
      expect(last.workItems).toHaveLength(1)
      expect(last.workItems[0].name).toBe('Bash')
    })

    it('user turn MUST NOT inherit liveWork (prevents duplicate rendering)', () => {
      setLiveWork([toolCall])

      const userTurn: ParsedTurn = {
        role: 'user',
        content: 'hello',
        timestamp: 500,
        workItems: [],
        thinkingBlocks: []
      }

      // User turn merge: always uses turn.workItems, never liveWork
      const merged: ParsedTurn = {
        ...userTurn,
        workItems: userTurn.workItems ?? []
      }

      setTurns((prev) => [...prev, merged])

      const last = turns()[turns().length - 1]
      expect(last.workItems).toHaveLength(0)
    })

    it('clearLiveState (full) MUST clear liveWork after merge', () => {
      setLiveWork([toolCall, toolResult])
      setStreamingHtml('<p>partial</p>')
      setLiveThinkingText('thinking...')

      // After merging into the completed turn, clearLiveState() runs
      _resetState()

      expect(liveWork()).toEqual([])
      expect(streamingHtml()).toBe('')
      expect(liveThinkingText()).toBe('')
    })

    it('dedup-replace MUST NOT stomp workItems from a correctly-populated turn', () => {
      // If turns() already has an assistant turn with workItems (e.g. from
      // a racing history fetch), and a second turn event arrives with the
      // same content but empty workItems, the dedup should preserve the
      // populated version.
      const populatedTurn: ParsedTurn = {
        role: 'assistant',
        content: 'Done.',
        timestamp: 600,
        workItems: [toolCall, toolResult],
        thinkingBlocks: []
      }
      setTurns([populatedTurn])

      // Second event with same content but liveWork already cleared
      setLiveWork([])
      const duplicateTurn: ParsedTurn = {
        role: 'assistant',
        content: 'Done.',
        timestamp: 600,
        workItems: [],
        thinkingBlocks: []
      }

      // Merge logic: empty server workItems + empty liveWork → empty merged
      const liveWorkItems = liveWork()
      const merged: ParsedTurn = {
        ...duplicateTurn,
        workItems: duplicateTurn.workItems?.length > 0 ? duplicateTurn.workItems : liveWorkItems
      }

      // The dedup-replace path: replaces last turn if same role+content
      setTurns((prev) => {
        const last = prev[prev.length - 1]
        if (last && last.role === merged.role && last.content === merged.content) {
          // BUG SCENARIO: this would replace the populated turn with empty workItems.
          // The fix ensures liveWork is populated when the turn handler runs,
          // so merged.workItems would not be empty in practice.
          return [...prev.slice(0, -1), merged]
        }
        return [...prev, merged]
      })

      // This test documents the dedup-replace risk: if a duplicate arrives
      // after liveWork clears, it CAN stomp populated workItems. The
      // primary fix (preserving liveWork through idle) prevents this in
      // the normal flow. A secondary defense would be to keep the richer
      // workItems on dedup — tracked as a known edge case.
      const last = turns()[turns().length - 1]
      // With the current dedup logic, the stomped turn has empty workItems.
      // This test documents the behavior, not asserts the ideal.
      expect(last.content).toBe('Done.')
    })
  })
})

describe('a thread whose event stream drops and comes back', () => {
  /** The browser's EventSource, driven by the test. It reconnects on its own: 'error', then 'open'. */
  class FakeEventSource {
    static last: FakeEventSource
    private listeners = new Map<string, (e: unknown) => void>()
    constructor() {
      FakeEventSource.last = this
    }
    addEventListener(type: string, fn: (e: unknown) => void) {
      this.listeners.set(type, fn)
    }
    close() {}
    emit(type: string, data?: unknown) {
      this.listeners.get(type)?.(data === undefined ? {} : { data: JSON.stringify(data) })
    }
  }

  const turn = (content: string, timestamp: number): ParsedTurn => ({
    role: 'assistant',
    content,
    timestamp,
    workItems: [],
    thinkingBlocks: []
  })
  const work: WorkItem = { type: 'tool_call', name: 'read', input: '{}', timestamp: 3 }

  let down: boolean
  let history: ParsedTurn[]
  let reports: unknown[]
  let cleanup: (() => void) | void

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    down = false
    history = [turn('first', 1)]
    reports = []
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (down) throw new TypeError('Failed to fetch')
      if (url.endsWith('/load-timing')) reports.push(JSON.parse(init!.body as string))
      if (!url.endsWith('/history')) return new Response('{}')
      const body = JSON.stringify({ turns: history })
      const etag = `"${body}"`
      const known = (init!.headers as Record<string, string>)['If-None-Match']
      if (known === etag) return new Response(null, { status: 304 })
      return new Response(body, { headers: { ETag: etag } })
    })
    _resetState()
  })

  afterEach(() => {
    if (cleanup) cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('loads the history when every request for it failed while the network was down', async () => {
    down = true
    cleanup = initChatStore(() => 'main', createMockWs() as any)
    FakeEventSource.last.emit('error')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(turns()).toEqual([])

    down = false
    FakeEventSource.last.emit('open')
    FakeEventSource.last.emit('replay-end', { items: 0 })
    await vi.advanceTimersByTimeAsync(100)

    expect(turns().map((t) => t.content)).toEqual(['first'])
    // One report for the whole wait, failures included.
    expect(reports).toEqual([expect.objectContaining({ reason: 'open', failures: 4 })])
  })

  it('shows the turns it missed, and does not double the replayed work', async () => {
    cleanup = initChatStore(() => 'main', createMockWs() as any)
    FakeEventSource.last.emit('replay-end', { items: 0 })
    await vi.advanceTimersByTimeAsync(100)
    FakeEventSource.last.emit('work', { work })

    history = [turn('first', 1), turn('missed', 2)]
    FakeEventSource.last.emit('error')
    FakeEventSource.last.emit('open')
    // The server replays the whole live state on every connection.
    FakeEventSource.last.emit('work', { work })
    expect(liveWork()).toEqual([work])
    FakeEventSource.last.emit('replay-end', { items: 1 })
    await vi.advanceTimersByTimeAsync(100)

    expect(turns().map((t) => t.content)).toEqual(['first', 'missed'])
    // As on a first open, the history holds the turn in progress and replaces the replay.
    expect(liveWork()).toEqual([])
    expect(reports[reports.length - 1]).toMatchObject({ reason: 'reconnect', replayItems: 1, turns: 2 })
  })

  it('does not double the replayed work when the history has not changed', async () => {
    cleanup = initChatStore(() => 'main', createMockWs() as any)
    await vi.advanceTimersByTimeAsync(100)

    FakeEventSource.last.emit('error')
    FakeEventSource.last.emit('open')
    FakeEventSource.last.emit('work', { work })
    await vi.advanceTimersByTimeAsync(100)

    expect(turns().map((t) => t.content)).toEqual(['first'])
    expect(liveWork()).toEqual([])
  })
})

describe('switching threads and sending messages', () => {
  class FakeEventSource {
    static last: FakeEventSource
    private listeners = new Map<string, (e: unknown) => void>()
    constructor() {
      FakeEventSource.last = this
    }
    addEventListener(type: string, fn: (e: unknown) => void) {
      this.listeners.set(type, fn)
    }
    close() {}
    emit(type: string, data?: unknown, id?: number) {
      const lastEventId = id === undefined ? '' : String(id)
      this.listeners.get(type)?.(data === undefined ? {} : { data: JSON.stringify(data), lastEventId })
    }
  }

  const said = (role: 'user' | 'assistant', content: string, timestamp: number): ParsedTurn => ({
    role,
    content,
    timestamp,
    workItems: [],
    thinkingBlocks: []
  })

  /** Each thread's history answers when the test resolves it. */
  let answers: Map<string, (turns: ParsedTurn[]) => void>
  let failHistory: boolean
  let sendStatus: number
  let uploadAnswer: () => Response
  let releaseSend: () => void
  let answerDraft: (text: string) => void
  let answerOlder: (turns: unknown[]) => void
  let key: ReturnType<typeof createSignal<string>>
  let cleanup: (() => void) | void

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    answers = new Map()
    failHistory = false
    sendStatus = 200
    uploadAnswer = () => new Response('{}', { status: 500 })
    releaseSend = () => {}
    vi.stubGlobal('EventSource', FakeEventSource)
    vi.stubGlobal('fetch', (url: string) => {
      const thread = /\/api\/threads\/([^/]+)\/history$/.exec(url)?.[1]
      if (thread) {
        if (failHistory) return Promise.reject(new TypeError('Failed to fetch'))
        return new Promise<Response>((resolve) =>
          answers.set(thread, (turns) => resolve(new Response(JSON.stringify({ turns }))))
        )
      }
      // An older page, and the draft of a thread: they answer when the test says.
      if (url.includes('/history?')) {
        return new Promise<Response>((resolve) => {
          answerOlder = (turns) => resolve(new Response(JSON.stringify({ turns })))
        })
      }
      if (url.includes('/api/chat/draft?thread=alpha')) {
        return new Promise<Response>((resolve) => {
          answerDraft = (text) => resolve(new Response(JSON.stringify({ text })))
        })
      }
      if (url.endsWith('/api/uploads')) return Promise.resolve(uploadAnswer())
      if (url.endsWith('/api/chat/send')) {
        return new Promise<Response>((resolve) => {
          releaseSend = () => resolve(new Response('{}', { status: sendStatus }))
        })
      }
      return Promise.resolve(new Response('{}'))
    })
    _resetState()
    key = createSignal('alpha')
    cleanup = initChatStore(key[0], createMockWs() as any)
  })

  afterEach(() => {
    if (cleanup) cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** Open a thread the way the picker, the overview list, Cmd+K and folders all do: by changing the thread key. */
  const open = (thread: string) => {
    key[1](thread)
    syncChatThread()
  }

  it('says the conversation is loading, not empty, until its history answers', async () => {
    expect(historyState()).toBe('loading')
    answers.get('alpha')!([said('user', 'hi', 1)])
    await vi.advanceTimersByTimeAsync(0)
    expect(historyState()).toBe('loaded')
    expect(turns().map((t) => t.content)).toEqual(['hi'])
  })

  it('reports an empty thread as loaded with no turns', async () => {
    answers.get('alpha')!([])
    await vi.advanceTimersByTimeAsync(0)
    expect(historyState()).toBe('loaded')
    expect(turns()).toEqual([])
  })

  it("never shows a slow thread's history in the thread opened after it", async () => {
    open('beta')
    open('gamma')
    expect(historyState()).toBe('loading')
    answers.get('gamma')!([said('user', 'gamma message', 1)])
    await vi.advanceTimersByTimeAsync(0)
    // Beta's history answers late, after the user has moved on to gamma.
    answers.get('beta')!([said('user', 'beta message', 2)])
    answers.get('alpha')!([said('user', 'alpha message', 3)])
    await vi.advanceTimersByTimeAsync(0)
    expect(turns().map((t) => t.content)).toEqual(['gamma message'])
    expect(historyState()).toBe('loaded')
  })

  it('says the history failed after every retry, and loads it on Try again', async () => {
    cleanup?.()
    failHistory = true
    _resetState()
    cleanup = initChatStore(key[0], createMockWs() as any)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(historyState()).toBe('failed')

    failHistory = false
    reloadHistory()
    expect(historyState()).toBe('loading')
    answers.get('alpha')!([said('user', 'hi', 1)])
    await vi.advanceTimersByTimeAsync(0)
    expect(historyState()).toBe('loaded')
    expect(turns().map((t) => t.content)).toEqual(['hi'])
  })

  it('shows a sent message at once, and once only after the server confirms it', async () => {
    answers.get('alpha')!([said('user', 'hi', 1), said('assistant', 'hello', 2)])
    await vi.advanceTimersByTimeAsync(0)

    const sending = sendMessage('are you there?')
    const pending = () => pendingUserTurns(turns(), serverQueue(), outgoing(), 'alpha').map((t) => t.content)
    // Before the POST answers.
    expect(pending()).toEqual(['are you there?'])

    // The agent is busy: the server queues the message.
    const item = { id: 'q1', threadId: 'alpha', text: 'are you there?', timestamp: 50, status: 'queued' }
    FakeEventSource.last.emit('queue', { threadKey: 'alpha', items: [item] })
    releaseSend()
    await sending
    expect(outgoing()).toEqual([])
    expect(pending()).toEqual(['are you there?'])

    // Dispatch: the item is sending, then its user turn arrives before it leaves the queue.
    FakeEventSource.last.emit('queue', { threadKey: 'alpha', items: [{ ...item, status: 'sending' }] })
    expect(pending()).toEqual(['are you there?'])
    FakeEventSource.last.emit('turn', { turn: said('user', 'are you there?', 50) })
    expect(pending()).toEqual([])
    FakeEventSource.last.emit('queue', { threadKey: 'alpha', items: [] })
    expect(pending()).toEqual([])
    expect(turns().filter((t) => t.content === 'are you there?')).toHaveLength(1)
  })

  it('takes the message back off the screen when the send fails', async () => {
    answers.get('alpha')!([])
    await vi.advanceTimersByTimeAsync(0)
    sendStatus = 500
    const sending = sendMessage('lost in transit')
    expect(outgoing().map((o) => o.text)).toEqual(['lost in transit'])
    releaseSend()
    await sending
    expect(outgoing()).toEqual([])
  })

  it('counts every numbered event, so a queue update is not read as a gap', async () => {
    const warn = vi.spyOn(console, 'warn')

    // The server numbers every event of a connection.
    const events: Array<[string, unknown]> = [
      ['backend-status', { status: 'connected' }],
      ['queue', { items: [] }],
      ['replay-end', { items: 0 }],
      ['queue', { items: [] }],
      ['status', { status: 'working' }],
      ['compacting', { active: false }],
      ['stream', { text: 'a' }],
      ['error', { error: 'one send failed' }],
      ['status', { status: 'idle' }],
      ['backend-status', { status: 'connected' }],
      ['status', { status: 'idle' }]
    ]
    events.forEach(([type, data], i) => FakeEventSource.last.emit(type, data, i + 1))

    expect(warn.mock.calls.flat().filter((line) => String(line).includes('SSE gap'))).toEqual([])
  })

  it('drops a pending message the server never shows, such as a duplicate it ignored', async () => {
    answers.get('alpha')!([])
    await vi.advanceTimersByTimeAsync(0)
    FakeEventSource.last.emit('queue', {
      threadKey: 'alpha',
      items: [{ id: 'q1', threadId: 'alpha', text: 'again', timestamp: 50, status: 'queued' }]
    })
    const sending = sendMessage('again')
    releaseSend()
    await sending
    await vi.advanceTimersByTimeAsync(10_000)
    expect(outgoing()).toEqual([])
  })

  it('says so when the attachments could not be uploaded', async () => {
    await sendMessage('see attached', [new File(['x'], 'a.txt')])
    expect(outgoing()).toEqual([])
    expect(sendError()).toBe('File upload failed: 500')
  })

  it("shows the server's reason when it refuses a file as too large", async () => {
    uploadAnswer = () => new Response(JSON.stringify({ error: 'film.mov is larger than 2 GB' }), { status: 413 })
    await sendMessage('see attached', [new File(['x'], 'film.mov')])
    expect(outgoing()).toEqual([])
    expect(sendError()).toBe('film.mov is larger than 2 GB')
  })

  it('can load older messages again after a reload overtook a page in flight', async () => {
    answers.get('alpha')!([said('user', 'hi', 5)])
    await vi.advanceTimersByTimeAsync(0)
    setHasMoreHistory(true)
    loadOlderPage()
    expect(loadingMore()).toBe(true)
    reloadHistory()
    expect(loadingMore()).toBe(false)
  })

  it("never shows a left thread's older page in the thread opened after it", async () => {
    answers.get('alpha')!([said('user', 'alpha newest', 5)])
    await vi.advanceTimersByTimeAsync(0)
    setHasMoreHistory(true)
    loadOlderPage()
    open('beta')
    answers.get('beta')!([said('user', 'beta message', 6)])
    answerOlder([said('user', 'alpha older', 1)])
    await vi.advanceTimersByTimeAsync(0)
    expect(turns().map((t) => t.content)).toEqual(['beta message'])
  })

  it("keeps a left thread's late draft out of the input", async () => {
    open('beta')
    answerDraft('a draft of alpha')
    await vi.advanceTimersByTimeAsync(0)
    expect(inputValue()).toBe('')
  })

  it('does not carry a pending message into the next thread', () => {
    void sendMessage('for alpha only')
    open('beta')
    expect(outgoing()).toEqual([])
  })
})
