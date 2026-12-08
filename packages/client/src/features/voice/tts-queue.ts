// Speech queue — plays whole replies one after another, never cutting one
// off for another, with no gap between a reply's clips. A reply (utterance)
// arrives as one clip or as streamed chunks. Each clip is decoded when it
// arrives and scheduled to start at the exact end of the one before, while
// that one still plays. The queue waits for late chunks rather than jumping
// to the next reply. A short cue sounds between back-to-back replies. An
// acknowledgement or a "Play aloud" request goes ahead of replies still
// waiting, but never interrupts the one playing. Only stop() cuts playback
// short.
//
// Every clip's report is called once: 'ended' when its audio has played out
// (or it could not be played at all), 'stopped' when stop() cut or dropped it.
//
// Pure scheduling: the player (decode, start at a time, cue, stop) is
// injected, so the queue runs the same under Web Audio and in tests.

export type PlayOutcome = 'ended' | 'stopped'

/** A clip the player has put on its audio clock. */
export interface Playback {
  /** When the clip ends, on the player's own clock. */
  endsAt: number
  /** Resolves when the clip has played out or was stopped. */
  done: Promise<void>
}

export interface SpeechPlayer<Sound = unknown> {
  /** Make a clip ready to play; rejects when it holds no playable audio. */
  decode(clip: ArrayBuffer): Promise<Sound>
  /** Start a sound at time `at` on the player's clock; at once when `at` is
   *  omitted or already past. */
  start(sound: Sound, at?: number): Playback
  /** Play the between-replies cue; resolve when it finishes. */
  cue(): Promise<void>
  /** Stop every sound started and still to end. */
  stop(): void
}

export interface SpeechClip {
  /** The reply this clip belongs to. */
  utterance: string
  clip: ArrayBuffer
  /** The reply's last clip. */
  last: boolean
  /** Ahead of waiting replies (acks, Play aloud). */
  priority?: boolean
  /** Told once what became of the clip. */
  report?: (outcome: PlayOutcome) => void
}

interface QueuedClip<Sound> {
  /** The decoded clip, null when it could not be decoded. */
  sound: Promise<Sound | null>
  report?: (outcome: PlayOutcome) => void
}

interface Utterance<Sound> {
  id: string
  /** Clips not yet scheduled. */
  clips: QueuedClip<Sound>[]
  /** Clips still to be reported. */
  unreported: Set<QueuedClip<Sound>>
  /** The last clip has arrived. */
  done: boolean
  priority: boolean
  /** Resolves a waiter when a clip arrives or the reply is stopped. */
  wake: (() => void) | null
}

export interface SpeechQueueOptions {
  /** Move on from a reply whose next chunk has not arrived this long after
   *  its audio ran out. A chunk that comes later still plays. */
  stallMs?: number
  /** Sound the cue when the previous reply ended less than this long ago. */
  cueWithinMs?: number
  now?: () => number
  onActiveChange?: (active: boolean) => void
}

/** Add to a set that keeps the newest 200 ids. */
function remember(ids: Set<string>, id: string): void {
  ids.add(id)
  if (ids.size > 200) ids.delete(ids.values().next().value!)
}

export function createSpeechQueue<Sound>(player: SpeechPlayer<Sound>, options: SpeechQueueOptions = {}) {
  const stallMs = options.stallMs ?? 20_000
  const cueWithinMs = options.cueWithinMs ?? 3_000
  const now = options.now ?? (() => Date.now())

  const queue: Utterance<Sound>[] = []
  let current: Utterance<Sound> | null = null
  /** Replies stop() cut or dropped: their late chunks stay silent. */
  const stopped = new Set<string>()
  /** Replies played to their last clip. */
  const completed = new Set<string>()
  let running = false
  let generation = 0
  /** When speech last finished playing: another reply starting soon after gets the cue. */
  let lastEndedAt = -Infinity
  let lastPlayed: string | null = null

  const setActive = (active: boolean) => options.onActiveChange?.(active)

  function report(u: Utterance<Sound>, clip: QueuedClip<Sound>, outcome: PlayOutcome): void {
    if (u.unreported.delete(clip)) clip.report?.(outcome)
  }

  function enqueue(item: SpeechClip): void {
    if (stopped.has(item.utterance)) {
      item.report?.('stopped')
      return
    }
    if (completed.has(item.utterance)) return
    let u = current?.id === item.utterance ? current : queue.find((q) => q.id === item.utterance)
    if (!u) {
      u = {
        id: item.utterance,
        clips: [],
        unreported: new Set(),
        done: false,
        priority: !!item.priority,
        wake: null
      }
      // Priority goes ahead of replies still waiting, after earlier priority ones.
      const at = u.priority ? queue.findIndex((q) => !q.priority) : -1
      queue.splice(at === -1 ? queue.length : at, 0, u)
    }
    if (u.done) return // the reply's last clip has arrived: it takes no more
    const clip: QueuedClip<Sound> = {
      // Decoded on arrival, so it is ready before its turn comes.
      sound: player.decode(item.clip).catch((err) => {
        console.error('[tts-queue] decode failed:', err)
        return null
      }),
      report: item.report
    }
    u.clips.push(clip)
    u.unreported.add(clip)
    if (item.last) u.done = true
    u.wake?.()
    if (!running) void run()
  }

  /** The next clip of `u`, waiting for a late chunk; undefined when the reply
   *  ends, stalls or is stopped. `audio` resolves when what is scheduled has
   *  played out: only then does the wait count towards a stall. */
  async function nextClip(u: Utterance<Sound>, gen: number, audio: Promise<unknown>) {
    const more = () => u.clips.length === 0 && !u.done && gen === generation
    if (more()) {
      await Promise.race([
        new Promise<void>((resolve) => {
          u.wake = resolve
        }),
        audio
      ])
    }
    if (more()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, stallMs)
        u.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    u.wake = null
    return gen === generation ? u.clips.shift() : undefined
  }

  /** Put every clip of `u` on the audio clock, each at the end of the one
   *  before; resolve when the last of them has played out. */
  async function playReply(u: Utterance<Sound>, gen: number): Promise<void> {
    let audio: Promise<unknown> = Promise.resolve()
    let endsAt: number | undefined
    let started = false
    for (let clip = await nextClip(u, gen, audio); clip; clip = await nextClip(u, gen, audio)) {
      const sound = await clip.sound
      if (gen !== generation) return
      let done: Promise<void> | undefined
      if (sound !== null) {
        if (!started) {
          started = true
          if (u.id !== lastPlayed && now() - lastEndedAt < cueWithinMs) await player.cue()
          if (gen !== generation) return
          lastPlayed = u.id
        }
        try {
          const playback = player.start(sound, endsAt)
          endsAt = playback.endsAt
          done = playback.done
        } catch (err) {
          console.error('[tts-queue] playback failed:', err)
        }
      }
      const scheduled = clip
      const played = done !== undefined
      // Reports go out in clip order; a clip that cannot sound counts as played in its turn.
      audio = Promise.all([audio, done]).then(() => {
        if (gen !== generation) return
        if (played) lastEndedAt = now()
        report(u, scheduled, 'ended')
      })
    }
    await audio
  }

  async function run(): Promise<void> {
    running = true
    setActive(true)
    const gen = generation
    while (gen === generation && queue.length > 0) {
      const u = queue.shift()!
      current = u
      await playReply(u, gen)
      // After stop(), a newer run may own `current` already.
      if (gen !== generation) return
      if (u.done && u.clips.length === 0) remember(completed, u.id)
      current = null
    }
    if (gen === generation) {
      running = false
      setActive(false)
    }
  }

  return {
    enqueue,
    /** Stop playback now and drop every queued reply. */
    stop(): void {
      generation++
      const cut = current ? [current, ...queue] : [...queue]
      queue.length = 0
      current = null
      running = false
      lastEndedAt = -Infinity
      lastPlayed = null
      for (const u of cut) {
        remember(stopped, u.id)
        for (const clip of [...u.unreported]) report(u, clip, 'stopped')
        u.wake?.()
      }
      player.stop()
      setActive(false)
    },
    /** Whether anything plays or waits to play. */
    active(): boolean {
      return running
    }
  }
}

export type SpeechQueue = ReturnType<typeof createSpeechQueue>
