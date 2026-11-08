import { describe, it, expect, beforeEach } from 'vitest'
import { voiceState, isRecording, setVoiceState, voiceTimerText, setVoiceTimerText } from './store.js'

describe('§3.4 Voice Store', () => {
  beforeEach(() => {
    setVoiceState('idle')
    setVoiceTimerText('')
  })

  it('MUST expose voiceState: Accessor<VoiceState>', () => {
    expect(voiceState()).toBe('idle')
  })

  it('MUST expose isRecording derived from voiceState === listening', () => {
    expect(isRecording()).toBe(false)
    setVoiceState('listening')
    expect(isRecording()).toBe(true)
    setVoiceState('idle')
    expect(isRecording()).toBe(false)
  })

  it('MUST expose voiceTimerText set by the streaming recorder', () => {
    expect(voiceTimerText()).toBe('')
    setVoiceTimerText('0:03')
    expect(voiceTimerText()).toBe('0:03')
  })
})
