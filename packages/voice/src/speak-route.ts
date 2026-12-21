// "Play aloud" — POST /api/voice/speak.
//
// Body: { text, threadId?, deviceId?, deviceName? }. A client whose device has
// a live connection gets the reply through that device's speech queue: 202
// { utterance }, and the audio follows as `voice.tts.audio` (409 while the
// device is muted). Any other caller gets the whole reply in the response:
// 200 { audio, spokenText, durationMs }.

import { Router } from 'express'
import type { Request, Response } from 'express'
import { skipsSpeech } from './speech-scheduler.js'
import { cutText, SPEAK_FALLBACK_CHARS } from './voice-response.js'

export interface SpeakRouteDeps {
  /** The speech queue (createVoiceResponse). */
  speech: {
    speak(request: { deviceName: string; text: string; threadId?: string; origin?: string }): string | undefined
  }
  /** A live connection's announced device name. */
  getDeviceName(deviceId: string): string | undefined
  isDeviceConnected(deviceName: string): boolean
  /** The configured TTS endpoint, '' when there is none. */
  ttsUrl(): string
  /** The LLM's spoken version of a text. */
  summarize(text: string): Promise<string>
  /** Whole-clip synthesis, for a caller with no connection to play on. */
  synthesize(text: string): Promise<{ audio: Buffer; durationMs: number }>
}

const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)

export function createSpeakRoute(deps: SpeakRouteDeps): Router {
  const router = Router()

  router.post('/api/voice/speak', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const text = textOf(body.text)
    if (!text?.trim()) {
      res.status(400).json({ error: 'text required' })
      return
    }
    if (!deps.ttsUrl()) {
      res.status(503).json({ error: 'No TTS service configured' })
      return
    }

    try {
      const deviceId = textOf(body.deviceId)
      const deviceName = (deviceId && deps.getDeviceName(deviceId)) || textOf(body.deviceName)
      if (deviceName && deps.isDeviceConnected(deviceName)) {
        const utterance = deps.speech.speak({
          deviceName,
          text,
          threadId: textOf(body.threadId),
          origin: deviceId
        })
        if (utterance) res.status(202).json({ utterance })
        else res.status(409).json({ error: 'Speech is muted on this device' })
        return
      }

      const summary = (await deps.summarize(text)).trim()
      const spokenText = summary && !skipsSpeech(summary) ? summary : cutText(text, SPEAK_FALLBACK_CHARS)
      const { audio, durationMs } = await deps.synthesize(spokenText)
      res.json({ audio: audio.toString('base64'), spokenText, durationMs })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[voice-speak] synthesis failed:', message)
      res.status(500).json({ error: message })
    }
  })

  return router
}
