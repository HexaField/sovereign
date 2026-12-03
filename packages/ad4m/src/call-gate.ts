// The call gate: which transcript lines of a call start a turn of the agent and which
// only join the transcript as context. Pure, so the waker input and a speech-to-text
// participant apply the same rule.

export interface CallGateConfig {
  /** Names that address the agent. A line holding one as a whole word, in any case, is addressed. */
  names: string[]
  /** Milliseconds after an addressed line in which every line starts a turn. 0 or less = off. */
  followUpMs: number
}

export interface CallGateState {
  /** When the last addressed line was said (ms). Only an addressed line sets it: a follow-up, or the agent's own reply, never renews it. */
  lastAddressedAt?: number
}

export interface CallGateVerdict {
  /** The line holds one of the agent's names. */
  addressed: boolean
  /** The line starts a turn: addressed, or inside the follow-up window. Otherwise it is sent as context only. */
  startTurn: boolean
  state: CallGateState
}

/** A letter, combining mark, digit or underscore: what a name must not touch (the SDK's word rule). */
const WORD_CHAR = '[\\p{L}\\p{M}\\p{N}_]'

/** Whether `text` holds one of `names` as a whole word, case-insensitively: "Hex," and "hey hex" do, "hexagon" and "Hexa" do not. */
export function addressesAgent(text: string, names: string[]): boolean {
  return names.some((name) => {
    const trimmed = name.trim()
    if (!trimmed) return false
    const escaped = trimmed.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
    return new RegExp(`(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`, 'iu').test(text)
  })
}

/**
 * Decide one line. `at` is when it was said (ms), so a late flush does not stretch the
 * window. The returned state is the one to pass with the next line.
 */
export function gateLine(text: string, at: number, state: CallGateState, config: CallGateConfig): CallGateVerdict {
  const addressed = addressesAgent(text, config.names)
  const inWindow =
    config.followUpMs > 0 && state.lastAddressedAt !== undefined && at - state.lastAddressedAt <= config.followUpMs
  return {
    addressed,
    startTurn: addressed || inWindow,
    state: addressed ? { lastAddressedAt: at } : state
  }
}

/** A transcript line as the call profile reads it: "Name: words", on one line. */
export function formatCallLine(name: string, text: string): string {
  return `${name.trim() || 'Someone'}: ${text.replace(/\s+/g, ' ').trim()}`
}
