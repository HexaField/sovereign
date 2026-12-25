import { describe, it, expect } from 'vitest'

describe('§P.7 Voice Enhancements', () => {
  it('§P.7 voice store exposes state transitions for transcription progress', async () => {
    const { voiceState, setVoiceState } = await import('./store.js')
    expect(voiceState()).toBe('idle')

    setVoiceState('processing')
    expect(voiceState()).toBe('processing')
    setVoiceState('idle')
  })
})
