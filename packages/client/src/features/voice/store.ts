import { createSignal } from 'solid-js'

export type VoiceState = 'idle' | 'listening' | 'speaking' | 'processing'

export const [voiceState, setVoiceState] = createSignal<VoiceState>('idle')
export const [voiceTimerText, setVoiceTimerText] = createSignal('')

export function isRecording(): boolean {
  return voiceState() === 'listening'
}
