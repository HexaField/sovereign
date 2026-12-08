// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { speakText } from './speak.js'
import { playBase64Audio } from './tts-player.js'
import { apiFetch } from '../../lib/api.js'
import { setDeviceName } from '../settings/device-name.js'

vi.mock('./tts-player.js', () => ({ playBase64Audio: vi.fn() }))
vi.mock('../../lib/api.js', () => ({ apiFetch: vi.fn() }))

const answer = (status: number, body: unknown) =>
  vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify(body), { status }))
const requested = () => JSON.parse(vi.mocked(apiFetch).mock.calls[0][1]!.body as string)

describe('speakText', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset()
    vi.mocked(playBase64Audio).mockClear()
    ;(window as unknown as { __sovereignDeviceId?: string }).__sovereignDeviceId = 'tab-1'
    setDeviceName('laptop')
  })

  it('asks the server to speak on this device, and leaves a queued reply to arrive over the socket', async () => {
    answer(202, { utterance: 'u1' })

    const result = await speakText('A reply.', 't1')

    expect(vi.mocked(apiFetch).mock.calls[0][0]).toBe('/api/voice/speak')
    expect(requested()).toEqual({ text: 'A reply.', threadId: 't1', deviceId: 'tab-1', deviceName: 'laptop' })
    expect(result).toEqual({ utterance: 'u1' })
    expect(playBase64Audio).not.toHaveBeenCalled()
  })

  it('plays audio the server returns in the response', async () => {
    answer(200, { audio: 'QUJD', spokenText: 'Spoken.', durationMs: 900 })

    const result = await speakText('A reply.')

    expect(playBase64Audio).toHaveBeenCalledWith('QUJD')
    expect(result).toEqual({ spokenText: 'Spoken.', durationMs: 900 })
  })

  it('throws the server’s reason, such as a muted device', async () => {
    answer(409, { error: 'Speech is muted on this device' })

    await expect(speakText('A reply.')).rejects.toThrow('Speech is muted on this device')
    expect(playBase64Audio).not.toHaveBeenCalled()
  })

  it('names the status when the server gives no reason', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response('oops', { status: 502 }))

    await expect(speakText('A reply.')).rejects.toThrow('TTS failed (502)')
  })
})
