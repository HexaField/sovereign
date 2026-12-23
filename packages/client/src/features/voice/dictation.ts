// Dictation into a text field: the same streaming speech-to-text the chat input uses,
// for any other field. The streaming module holds one session, so one field dictates
// at a time: starting another stops the first.

import { createSignal, onCleanup } from 'solid-js'
import {
  hasActiveSession,
  initStreaming,
  pauseStreaming,
  startStreaming,
  stopStreaming,
  streamingState
} from './streaming.js'

let initialised = false
function ensureInit(): void {
  if (initialised) return
  initialised = true
  void import('../../ws/index.js').then(({ wsStore }) => initStreaming(wsStore))
}

/** The field that owns the running session, if any. */
const [owner, setOwner] = createSignal<symbol | null>(null)

export interface Dictation {
  /** True while this field's microphone is listening. */
  listening: () => boolean
  /** True when the microphone could not start (no permission, no device). */
  failed: () => boolean
  /** Start, pause or resume this field's dictation. */
  toggle: () => Promise<void>
  /** End this field's session, keeping the text. */
  stop: () => void
}

/**
 * Dictation for one field. `value` reads the field's text, `set` writes it: each
 * transcript replaces the text with what was there at the start plus what was said.
 */
export function createDictation(value: () => string, set: (text: string) => void): Dictation {
  const me = Symbol('dictation')
  const [failed, setFailed] = createSignal(false)
  const apply = (full: string) => {
    if (owner() === me) set(full)
  }
  const stop = () => {
    if (owner() !== me) return
    setOwner(null)
    stopStreaming()
  }
  const toggle = async () => {
    ensureInit()
    setFailed(false)
    if (owner() === me && streamingState() === 'streaming') {
      pauseStreaming()
      return
    }
    // This field's paused session resumes; another field's session ends first.
    if (owner() !== me && hasActiveSession()) stopStreaming()
    setOwner(me)
    try {
      await startStreaming(value(), apply)
    } catch {
      setOwner(null)
      setFailed(true)
    }
  }
  onCleanup(stop)
  return { listening: () => owner() === me && streamingState() === 'streaming', failed, toggle, stop }
}
