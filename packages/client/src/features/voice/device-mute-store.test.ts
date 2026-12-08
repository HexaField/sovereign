import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { deviceMuted, initDeviceMuteStore, toggleDeviceMute } from './device-mute-store.js'
import type { WsStore } from '../../ws/ws-store.js'

/** A socket the test speaks through as the server. */
function fakeWs() {
  const handlers = new Map<string, (msg: any) => void>()
  const state = { connected: true }
  const send = vi.fn()
  const ws = {
    connected: () => state.connected,
    send,
    on: (type: string, handler: (msg: any) => void) => {
      handlers.set(type, handler)
      return () => handlers.delete(type)
    }
  } as unknown as WsStore
  const server = (muted: boolean) => handlers.get('voice.tts.mute')?.({ type: 'voice.tts.mute', muted })
  return { ws, send, state, server }
}

describe('device mute store', () => {
  let socket: ReturnType<typeof fakeWs>
  let cleanup: () => void

  beforeEach(() => {
    socket = fakeWs()
    cleanup = initDeviceMuteStore(socket.ws)
  })
  afterEach(() => cleanup())

  it('shows the state the server sends', () => {
    expect(deviceMuted()).toBe(false)
    socket.server(true)
    expect(deviceMuted()).toBe(true)
    socket.server(false)
    expect(deviceMuted()).toBe(false)
  })

  it('asks for the opposite state and waits for the server to move it', () => {
    toggleDeviceMute()
    expect(socket.send).toHaveBeenLastCalledWith({ type: 'voice.tts.mute', muted: true })
    expect(deviceMuted()).toBe(false)

    socket.server(true)
    toggleDeviceMute()
    expect(socket.send).toHaveBeenLastCalledWith({ type: 'voice.tts.mute', muted: false })
    expect(deviceMuted()).toBe(true)
  })

  it('sends nothing on its own, and nothing while disconnected', () => {
    socket.server(true)
    expect(socket.send).not.toHaveBeenCalled()

    socket.state.connected = false
    toggleDeviceMute()
    expect(socket.send).not.toHaveBeenCalled()
  })
})
