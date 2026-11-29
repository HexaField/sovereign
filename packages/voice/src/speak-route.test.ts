import { describe, it, expect, vi, afterEach } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createSpeakRoute, type SpeakRouteDeps } from './speak-route.js'

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

async function serve(over: Partial<SpeakRouteDeps> = {}) {
  const deps = {
    speech: { speak: vi.fn((): string | undefined => 'u1') },
    getDeviceName: vi.fn((id: string) => (id === 'tab-1' ? 'laptop' : undefined)),
    isDeviceConnected: vi.fn((name: string) => name === 'laptop'),
    ttsUrl: () => 'http://tts.local',
    summarize: vi.fn(async (_text: string) => 'Spoken text.'),
    synthesize: vi.fn(async (_text: string) => ({ audio: Buffer.from('wav'), durationMs: 900 })),
    ...over
  }
  const app = express()
  app.use(express.json())
  app.use(createSpeakRoute(deps))
  const server = app.listen(0)
  servers.push(server)
  await new Promise((resolve) => server.once('listening', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/voice/speak`
  const post = async (body: unknown) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
    return { status: res.status, body: await res.json() }
  }
  return { deps, post }
}

describe('POST /api/voice/speak', () => {
  it('queues the text for the asking connection’s device and answers 202', async () => {
    const { deps, post } = await serve()

    const res = await post({ text: 'A reply.', deviceId: 'tab-1', deviceName: 'stale name', threadId: 't1' })

    expect(res).toEqual({ status: 202, body: { utterance: 'u1' } })
    expect(deps.speech.speak).toHaveBeenCalledWith({
      deviceName: 'laptop',
      text: 'A reply.',
      threadId: 't1',
      preferred: 'tab-1'
    })
    expect(deps.synthesize).not.toHaveBeenCalled()
  })

  it('finds the device by name when the connection id is unknown', async () => {
    const { deps, post } = await serve()

    const res = await post({ text: 'A reply.', deviceId: 'gone', deviceName: 'laptop' })

    expect(res.status).toBe(202)
    expect(deps.speech.speak).toHaveBeenCalledWith({
      deviceName: 'laptop',
      text: 'A reply.',
      threadId: undefined,
      preferred: 'gone'
    })
  })

  it('answers 409 while the device is muted', async () => {
    const { deps, post } = await serve({ speech: { speak: () => undefined } })

    const res = await post({ text: 'A reply.', deviceId: 'tab-1' })

    expect(res).toEqual({ status: 409, body: { error: 'Speech is muted on this device' } })
    expect(deps.synthesize).not.toHaveBeenCalled()
  })

  it('returns the audio itself to a client with no connected device', async () => {
    const { deps, post } = await serve()

    for (const body of [{ text: 'A reply.' }, { text: 'A reply.', deviceName: 'worker' }]) {
      expect(await post(body)).toEqual({
        status: 200,
        body: { audio: Buffer.from('wav').toString('base64'), spokenText: 'Spoken text.', durationMs: 900 }
      })
    }
    expect(deps.speech.speak).not.toHaveBeenCalled()
  })

  it.each(['', '  ', 'SKIP', 'SKIP.'])('reads the text itself when the summary is %j', async (summary) => {
    const { deps, post } = await serve({ summarize: async () => summary })

    const res = await post({ text: `Long text. ${'x'.repeat(600)}` })

    expect(res.body.spokenText).toBe(`Long text. ${'x'.repeat(600)}`.slice(0, 500))
    expect(deps.synthesize).toHaveBeenCalledWith(res.body.spokenText)
  })

  it('answers 400 without text', async () => {
    const { post } = await serve()
    expect((await post({})).status).toBe(400)
    expect((await post({ text: 7 })).status).toBe(400)
  })

  it('answers 503 with no TTS service', async () => {
    const { deps, post } = await serve({ ttsUrl: () => '' })
    expect((await post({ text: 'A reply.', deviceId: 'tab-1' })).status).toBe(503)
    expect(deps.speech.speak).not.toHaveBeenCalled()
  })

  it('answers 500 when synthesis fails', async () => {
    const { post } = await serve({
      synthesize: async () => {
        throw new Error('TTS service down')
      }
    })
    expect(await post({ text: 'A reply.' })).toEqual({ status: 500, body: { error: 'TTS service down' } })
  })
})
