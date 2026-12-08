// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  initTtsOverrideStore,
  loadTtsOverride,
  toggleTtsOverride,
  ttsActiveHere,
  ttsOverrideDevice
} from './tts-override-store.js'
import { setDeviceName } from '../settings/device-name.js'
import { apiFetch } from '../../lib/api.js'
import type { WsStore } from '../../ws/ws-store.js'

vi.mock('../../ws/index.js', () => ({ wsStore: { send: vi.fn(), on: vi.fn(), connected: () => false } }))
vi.mock('../../lib/api.js', () => ({ apiFetch: vi.fn() }))

describe('TTS override store', () => {
  const handlers = new Map<string, (msg: any) => void>()
  const send = vi.fn()
  const ws = {
    send,
    on: (type: string, handler: (msg: any) => void) => {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    }
  } as unknown as WsStore
  const broadcast = (threadId: string, deviceName: string | null) =>
    handlers.get('voice.tts-override.state')!({ threadId, enabled: !!deviceName, deviceName })
  let cleanup: () => void

  beforeEach(() => {
    send.mockClear()
    setDeviceName('laptop')
    cleanup = initTtsOverrideStore(ws)
  })
  afterEach(() => cleanup())

  it('keeps each thread’s state apart', () => {
    broadcast('t1', 'laptop')
    broadcast('t2', 'phone')

    expect([ttsActiveHere('t1'), ttsOverrideDevice('t1')]).toEqual([true, 'laptop'])
    expect([ttsActiveHere('t2'), ttsOverrideDevice('t2')]).toEqual([false, 'phone'])
    expect([ttsActiveHere('t3'), ttsOverrideDevice('t3')]).toEqual([false, null])
  })

  it('loads a thread’s state from the server', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ enabled: true, deviceName: 'phone' })))

    await loadTtsOverride('a thread')

    expect(apiFetch).toHaveBeenCalledWith('/api/voice/tts-override?threadId=a%20thread')
    expect(ttsOverrideDevice('a thread')).toBe('phone')
  })

  it('turns on here, also when another device holds it', () => {
    broadcast('t1', 'phone')

    toggleTtsOverride('t1')

    expect(send.mock.calls).toEqual([[{ type: 'voice.tts-override', threadId: 't1', enabled: true }]])
    expect(ttsActiveHere('t1')).toBe(true)
  })

  it('turns off when active here, and stops the speech on this device', () => {
    broadcast('t1', 'laptop')

    toggleTtsOverride('t1')

    expect(send.mock.calls).toEqual([
      [{ type: 'voice.tts-override', threadId: 't1', enabled: false }],
      [{ type: 'voice.tts.stop' }]
    ])
    expect(ttsOverrideDevice('t1')).toBeNull()
  })
})
