import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createSpeechQueue, type SpeechPlayer } from './tts-queue.js'

/** A player on an audio clock (the fake timers' time): it records what sounds,
 *  and when each clip was scheduled to start and end. */
function timelinePlayer({ clipMs = 100, decodeMs = 0 } = {}) {
  const log: string[] = []
  const starts: { name: string; at: number; endsAt: number }[] = []
  const stops = new Set<() => void>()
  const player: SpeechPlayer<string> = {
    decode: async (clip) => {
      const name = new TextDecoder().decode(clip)
      if (decodeMs) await new Promise((resolve) => setTimeout(resolve, decodeMs))
      if (name.startsWith('broken')) throw new Error('not audio')
      return name
    },
    start: (name, at) => {
      const startAt = Math.max(at ?? 0, Date.now())
      const endsAt = startAt + clipMs
      starts.push({ name, at: startAt, endsAt })
      const done = new Promise<void>((resolve) => {
        const begin = setTimeout(() => log.push(name), startAt - Date.now())
        const end = setTimeout(() => finish(), endsAt - Date.now())
        const finish = () => {
          clearTimeout(begin)
          clearTimeout(end)
          stops.delete(stop)
          resolve()
        }
        const stop = () => {
          if (Date.now() >= startAt) log.push('(stopped)')
          finish()
        }
        stops.add(stop)
      })
      return { endsAt, done }
    },
    cue: async () => {
      log.push('cue')
    },
    stop: () => {
      for (const stop of [...stops]) stop()
    }
  }
  return { player, log, starts }
}

const clip = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer

describe('speech queue', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('plays two replies whose chunks interleave one whole reply at a time, with a cue between', async () => {
    const { player, log } = timelinePlayer()
    const q = createSpeechQueue(player)
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: false })
    q.enqueue({ utterance: 'B', clip: clip('B0'), last: false })
    q.enqueue({ utterance: 'A', clip: clip('A1'), last: false })
    q.enqueue({ utterance: 'B', clip: clip('B1'), last: true })
    q.enqueue({ utterance: 'A', clip: clip('A2'), last: true })
    await vi.runAllTimersAsync()

    expect(log).toEqual(['A0', 'A1', 'A2', 'cue', 'B0', 'B1'])
    expect(q.active()).toBe(false)
  })

  it('schedules each clip at the exact end of the one before, decoding while it plays', async () => {
    const { player, starts } = timelinePlayer({ clipMs: 100, decodeMs: 30 })
    const q = createSpeechQueue(player)
    const t0 = Date.now()
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: false })
    q.enqueue({ utterance: 'A', clip: clip('A1'), last: false })
    await vi.advanceTimersByTimeAsync(80) // A0 plays
    q.enqueue({ utterance: 'A', clip: clip('A2'), last: false })
    await vi.advanceTimersByTimeAsync(40)
    // A1 and A2 are already on the audio clock while A0 still plays.
    expect(starts.map((s) => [s.name, s.at - t0])).toEqual([
      ['A0', 30],
      ['A1', 130],
      ['A2', 230]
    ])

    await vi.advanceTimersByTimeAsync(500) // the audio runs out
    q.enqueue({ utterance: 'A', clip: clip('A3'), last: true })
    await vi.runAllTimersAsync()
    expect(starts[3].at - t0).toBe(650) // at once, after its decode
  })

  it('reports each clip as ended when its audio has played out', async () => {
    const { player } = timelinePlayer({ clipMs: 100 })
    const q = createSpeechQueue(player)
    const reports: string[] = []
    const t0 = Date.now()
    for (const [i, last] of [
      [0, false],
      [1, true]
    ] as const) {
      q.enqueue({
        utterance: 'A',
        clip: clip(`A${i}`),
        last,
        report: (outcome) => reports.push(`A${i} ${outcome} ${Date.now() - t0}`)
      })
    }
    await vi.advanceTimersByTimeAsync(99)
    expect(reports).toEqual([])
    await vi.runAllTimersAsync()

    expect(reports).toEqual(['A0 ended 100', 'A1 ended 200'])
  })

  it('reports every cut or dropped clip as stopped, once, and late chunks of a stopped reply too', async () => {
    const { player, log } = timelinePlayer({ clipMs: 100 })
    const q = createSpeechQueue(player)
    const reports: string[] = []
    const add = (utterance: string, name: string, last = false) =>
      q.enqueue({ utterance, clip: clip(name), last, report: (outcome) => reports.push(`${name} ${outcome}`) })
    add('A', 'A0')
    add('A', 'A1')
    add('A', 'A2')
    add('B', 'B0', true)
    await vi.advanceTimersByTimeAsync(150) // A0 played, A1 sounds
    q.stop()
    add('A', 'A3', true)
    await vi.runAllTimersAsync()

    expect(reports).toEqual(['A0 ended', 'A1 stopped', 'A2 stopped', 'B0 stopped', 'A3 stopped'])
    expect(log).toEqual(['A0', 'A1', '(stopped)'])
  })

  it('counts a clip that cannot be decoded as played, in its turn, and plays on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { player, log } = timelinePlayer({ clipMs: 100 })
    const q = createSpeechQueue(player)
    const reports: string[] = []
    for (const name of ['A0', 'broken', 'A2']) {
      q.enqueue({
        utterance: 'A',
        clip: clip(name),
        last: name === 'A2',
        report: (outcome) => reports.push(`${name} ${outcome}`)
      })
    }
    await vi.runAllTimersAsync()

    expect(log).toEqual(['A0', 'A2'])
    expect(reports).toEqual(['A0 ended', 'broken ended', 'A2 ended'])
    expect(q.active()).toBe(false)
    vi.restoreAllMocks()
  })

  it('waits for a reply’s late chunk instead of jumping to the next reply', async () => {
    const { player, log } = timelinePlayer()
    const q = createSpeechQueue(player)
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: false })
    q.enqueue({ utterance: 'B', clip: clip('B0'), last: true })
    await vi.advanceTimersByTimeAsync(2000) // A0 done, A1 still synthesising
    expect(log).toEqual(['A0'])

    q.enqueue({ utterance: 'A', clip: clip('A1'), last: true })
    await vi.runAllTimersAsync()
    expect(log).toEqual(['A0', 'A1', 'cue', 'B0'])
  })

  it('counts the wait for a late chunk from when the audio runs out', async () => {
    const { player, log } = timelinePlayer({ clipMs: 10_000 })
    const q = createSpeechQueue(player, { stallMs: 5000 })
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: false })
    q.enqueue({ utterance: 'B', clip: clip('B0'), last: true })
    await vi.advanceTimersByTimeAsync(12_000)
    q.enqueue({ utterance: 'A', clip: clip('A1'), last: true })
    await vi.runAllTimersAsync()

    expect(log).toEqual(['A0', 'A1', 'cue', 'B0'])
  })

  it('moves on from a reply whose next chunk is very late, and still plays the chunk when it comes', async () => {
    const { player, log } = timelinePlayer()
    const q = createSpeechQueue(player, { stallMs: 5000 })
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: false })
    q.enqueue({ utterance: 'B', clip: clip('B0'), last: true })
    await vi.advanceTimersByTimeAsync(5150)
    q.enqueue({ utterance: 'A', clip: clip('A1'), last: true })
    await vi.runAllTimersAsync()

    expect(log).toEqual(['A0', 'B0', 'cue', 'A1'])
    expect(q.active()).toBe(false)
  })

  it('puts an ack ahead of waiting replies without interrupting the one playing', async () => {
    const { player, log } = timelinePlayer()
    const q = createSpeechQueue(player)
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: true })
    q.enqueue({ utterance: 'B', clip: clip('B0'), last: true })
    q.enqueue({ utterance: 'ack', clip: clip('ack'), last: true, priority: true })
    await vi.runAllTimersAsync()
    expect(log).toEqual(['A0', 'cue', 'ack', 'cue', 'B0'])
  })

  it('sounds no cue before a reply that starts after a quiet gap', async () => {
    const { player, log } = timelinePlayer()
    const q = createSpeechQueue(player, { cueWithinMs: 3000 })
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: true })
    await vi.advanceTimersByTimeAsync(10_000)
    q.enqueue({ utterance: 'B', clip: clip('B0'), last: true })
    await vi.runAllTimersAsync()
    expect(log).toEqual(['A0', 'B0'])
  })

  it('stop() cuts the current clip, drops the queue, and reports inactive', async () => {
    const { player, log } = timelinePlayer()
    const active: boolean[] = []
    const q = createSpeechQueue(player, { onActiveChange: (a) => active.push(a) })
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: false })
    q.enqueue({ utterance: 'B', clip: clip('B0'), last: true })
    await vi.advanceTimersByTimeAsync(50)
    q.stop()
    q.enqueue({ utterance: 'A', clip: clip('A1'), last: true }) // the stopped reply takes no more
    await vi.runAllTimersAsync()

    expect(log).toEqual(['A0', '(stopped)'])
    expect(q.active()).toBe(false)
    expect(active).toEqual([true, false])

    q.enqueue({ utterance: 'C', clip: clip('C0'), last: true }) // a new reply plays again, no cue
    await vi.runAllTimersAsync()
    expect(log).toEqual(['A0', '(stopped)', 'C0'])
  })

  it('a reply queued right after stop() keeps its late chunks once the stopped run unwinds', async () => {
    const { player, log } = timelinePlayer()
    const q = createSpeechQueue(player)
    q.enqueue({ utterance: 'A', clip: clip('A0'), last: false })
    await vi.advanceTimersByTimeAsync(50)
    q.stop()
    q.enqueue({ utterance: 'C', clip: clip('C0'), last: false })
    await vi.advanceTimersByTimeAsync(50) // the stopped run resumes while C0 plays
    q.enqueue({ utterance: 'C', clip: clip('C1'), last: true })
    await vi.advanceTimersByTimeAsync(300)

    expect(log).toEqual(['A0', '(stopped)', 'C0', 'C1'])
    expect(q.active()).toBe(false)
  })
})
