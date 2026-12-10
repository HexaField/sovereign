/** The parts of `voice-participant.ts` that need no call: its flags, its call thread, what it says and when. */

export interface ParticipantOptions {
  /** The assistant's name: its user in the world file, how it is addressed, how it introduces itself. */
  name: string
  /** Whose assistant it is; unset names no one. */
  owner?: string
  /** Sovereign's URL. With it the call's brain is a call thread; without it, the local LLM directly. */
  sovereign?: string
  /** The thread's harness profile and model; unset takes the server's `calls.harness` / `calls.model`. */
  harness?: string
  model?: string
  /** The thread's input; unset takes the server's `calls.defaultInput`. */
  listen?: { mode?: 'stt' | 'waker'; perspective?: string; record?: string }
}

export function participantOptions(argv: string[]): ParticipantOptions {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    if (i < 0) return undefined
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
    return value
  }
  const input = flag('input')
  if (input !== undefined && input !== 'stt' && input !== 'waker') throw new Error('--input must be stt or waker')
  const sovereign = flag('sovereign')
  if (input === 'waker' && !sovereign) throw new Error('--input waker needs --sovereign')
  const perspective = flag('perspective')
  const record = flag('record')
  return {
    name: flag('name') ?? 'Hex',
    owner: flag('owner'),
    sovereign,
    harness: flag('harness'),
    model: flag('model'),
    listen: input || perspective || record ? { mode: input, perspective, record } : undefined
  }
}

/** The `POST /api/threads` body of the call thread. */
export function threadCreateBody(options: ParticipantOptions, room: string, tile: string) {
  return {
    label: `Call: ${room.slice(-12)}`,
    toolProfile: 'call',
    ephemeral: true,
    tile,
    ...(options.harness ? { harness: options.harness } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.listen ? { listen: options.listen } : {})
  }
}

/** Speech recognition writes "Hex" several ways. */
const HEARD_AS: Record<string, string[]> = { hex: ['hexes', 'hexs', 'hecks', 'heks'] }

export function addressPattern(name: string): RegExp {
  const forms = [name, ...(HEARD_AS[name.toLowerCase()] ?? [])]
  return new RegExp(`\\b(${forms.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i')
}

/** How long after a spoken answer its speaker may follow up without the name. */
export const FOLLOW_UP_MS = 20_000

/**
 * Which lines start a turn: one that names the assistant, or one from a speaker whose own line got a
 * spoken answer less than `followUpMs` ago. Only speech opens that window, so a turn that ends silent
 * opens none, and neither does speech with no addressed line before it (presence's answer).
 * Accepted limit: if two turns overlap, the window goes to the speaker of the later line.
 */
export function followUps(address: RegExp, followUpMs = FOLLOW_UP_MS) {
  const openUntil = new Map<string, number>()
  /** The speaker of the last line that started a turn, until that turn speaks or ends. */
  let lastAddressed: string | undefined
  return {
    startsTurn: (speaker: string, text: string, now: number): boolean =>
      address.test(text) || now < (openUntil.get(speaker) ?? 0),
    /** A line of `speaker` started a turn. */
    addressed(speaker: string): void {
      lastAddressed = speaker
    },
    /** The turn speaks: returns what opens the window of the speaker it answers, once the speech is heard. */
    answering(): (heardBy: number) => void {
      const speaker = lastAddressed
      lastAddressed = undefined
      return (heardBy) => {
        if (speaker !== undefined) openUntil.set(speaker, heardBy + followUpMs)
      }
    },
    /** The turn ended: a silent one answers nobody, so later speech opens no window. */
    ended(): void {
      lastAddressed = undefined
    }
  }
}

/** Resolves once `quiet()` holds, or after `maxMs`. */
export async function whenQuiet(quiet: () => boolean, maxMs: number, pollMs = 100): Promise<void> {
  const deadline = Date.now() + maxMs
  while (!quiet() && Date.now() < deadline) await new Promise((r) => setTimeout(r, pollMs))
}

/** A reply as the speech synthesizer can read it: no reasoning, markdown characters or emoji. */
export function plainSpeech(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/[*_#`]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .trim()
}

export interface ChatMessage {
  role: 'system' | 'user'
  content: string
}

/** What asks the voice model to say a call thread's reply the way a person would. */
export function spokenMessages(text: string): ChatMessage[] {
  return [
    {
      role: 'system',
      content:
        'You turn the written reply of an assistant into what it says aloud in a call. The user message is that reply: rewrite it, do not answer it or comment on it, however short it is. Write one to three short spoken sentences in plain words, with the same meaning. Keep every fact and add none. Do not add greetings, offers or questions. No markdown, lists, code or emoji. Replace file paths and URLs with a short plain name (the file or site name). Output only the sentences.'
    },
    { role: 'user', content: text }
  ]
}

/** The longest reply that is spoken as written. */
const PLAIN_MAX_CHARS = 300

const NOT_PLAIN_SPEECH = [
  // Markdown: emphasis and code, headings, lists, tables, links, underscore emphasis.
  /[*`]/,
  /^\s{0,3}#{1,6}\s/m,
  /^\s*(?:[-+•]|\d{1,3}[.)])\s/m,
  /^\s*\|.*\|\s*$/m,
  /\[[^\]\n]*\]\([^)\n]*\)/,
  /(?<![\p{L}\p{N}])_{1,2}(?=\S)[^_\n]*\S_{1,2}(?![\p{L}\p{N}])/u,
  // URLs.
  /\b[a-z][a-z+.-]*:\/\/|\bwww\.\S/i,
  // File paths: from a root, folder/file.ext, or two slashes after a name. Not "and/or" or a date.
  /(?<![\w.])(?:~|\.{1,2})?\/[\w.-]+/,
  /[\w.-]\/(?:[\w.-]+\/)*[\w-][\w.-]*\.[a-z]{1,5}\b/i,
  /[a-z][\w.-]*\/[\w.-]+\/[\w.-]+/i,
  /\p{Extended_Pictographic}/u
]

const withoutThinking = (text: string): string => text.replace(/<think>[\s\S]*?<\/think>/g, '').trim()

/** Whether a reply has to be worded for speech. Plain, short text does not: a small model asked to
 *  reword "Paris." adds facts to it. */
export function needsWording(text: string): boolean {
  const reply = withoutThinking(text)
  return reply.length > PLAIN_MAX_CHARS || NOT_PLAIN_SPEECH.some((pattern) => pattern.test(reply))
}

/** What to speak for `text`: itself when it is already plain speech, else the voice model’s rewrite,
 *  or the cleaned text when that fails, so no reply is lost. */
export async function spokenForm(
  text: string,
  complete: (messages: ChatMessage[]) => Promise<string>,
  failed: (error: Error) => void
): Promise<string> {
  if (!needsWording(text)) return withoutThinking(text)
  try {
    const spoken = plainSpeech(await complete(spokenMessages(text)))
    if (spoken) return spoken
    throw new Error('empty rewrite')
  } catch (e) {
    failed(e as Error)
    return plainSpeech(text)
  }
}

export function phrases({ name, owner }: ParticipantOptions) {
  const whose = owner ? `${owner}'s assistant` : 'an assistant'
  const machine = owner ? `${owner}'s machine` : 'this machine'
  return {
    /** The system prompt of the direct-LLM mode, where every stage runs locally. */
    system: `You are ${name}, ${whose}, present in a video call as a participant. Everything about you in this call runs locally on ${machine}: speech recognition, this model, and speech synthesis. User turns are what people in the call said, prefixed by their name; speech recognition can garble words. Answer the most recent line, building on what was said before, in one or two short spoken sentences. Never repeat an earlier answer. Plain words, no lists, no markdown, no emoji. If you do not know, say so briefly.`,
    /** `local`: hearing, thinking and speaking all run on this machine. */
    greeting: (local: boolean) =>
      local ? `Hi, ${name} here. Everything I hear and say in this call stays on ${machine}.` : `Hi, ${name} here.`
  }
}

/**
 * The WE presence state of an assistant in `room` (or of one that left it, `inCall` false). WE draws a
 * tile, and plays the audio, only for an agent whose presence holds a live `call` activity for the
 * call, so the media alone shows nothing. WE sends this as `{ v: 1, state }` on `we://ephemeral/presence`.
 */
export function presenceState(agentId: string, room: string, datasetUri: string, inCall: boolean, now = Date.now()) {
  const record = room.startsWith('call:') ? room.slice('call:'.length) : undefined
  return {
    agentId,
    updatedAt: now,
    availability: 'available',
    activities: inCall
      ? [
          {
            type: 'call',
            id: room,
            media: { audioEnabled: true, videoEnabled: true, screenShareEnabled: false },
            anchor: { datasetUri },
            ...(record ? { record } : {})
          }
        ]
      : []
  }
}
