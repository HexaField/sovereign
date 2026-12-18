// Speech scheduler: one job at a time per device name, driven by a fake clock
// and hand-fed LLM and TTS streams.

import { describe, expect, it } from 'vitest'
import type { SpeakerHints } from '@sovereign/primitives'
import {
  createSpeechScheduler,
  SPEECH_TIMING,
  wavDurationMs,
  type SpeechAudioMessage,
  type SpeechClip,
  type SpeechClock,
  type SpeechJob,
  type SpeechJobRequest,
  type SpeechOutcome
} from './speech-scheduler.js'

/** Let every pending promise continuation run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r))
}

function fakeClock() {
  let now = 0
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const clock: SpeechClock = {
    setTimeout(fn, ms) {
      timers.set(++seq, { at: now + ms, fn })
      return seq
    },
    clearTimeout(handle) {
      timers.delete(handle as number)
    }
  }
  async function advance(ms: number): Promise<void> {
    const end = now + ms
    await settle()
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
      if (!due) break
      timers.delete(due[0])
      now = due[1].at
      due[1].fn()
      await settle()
    }
    now = end
    await settle()
  }
  return { clock, advance, pending: () => timers.size }
}

/** A 16-bit mono WAV of silence, base64. */
function wav(samples: number, rate = 24000): string {
  const buf = Buffer.alloc(44 + samples * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + samples * 2, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(samples * 2, 40)
  return buf.toString('base64')
}

/** An LLM stream the test feeds delta by delta. */
class TextFeed {
  private queue: Array<{ value?: string; end?: boolean; error?: Error }> = []
  private wake: (() => void) | undefined
  pulled = 0
  readonly job: SpeechJob
  readonly signal: AbortSignal
  constructor(job: SpeechJob, signal: AbortSignal) {
    this.job = job
    this.signal = signal
  }
  push(...deltas: string[]): void {
    for (const value of deltas) this.queue.push({ value })
    this.wake?.()
  }
  end(): void {
    this.queue.push({ end: true })
    this.wake?.()
  }
  fail(message: string): void {
    this.queue.push({ error: new Error(message) })
    this.wake?.()
  }
  async *stream(): AsyncGenerator<string> {
    for (;;) {
      while (this.queue.length === 0) await new Promise<void>((r) => (this.wake = r))
      const item = this.queue.shift()!
      if (item.error) throw item.error
      if (item.end) return
      this.pulled++
      yield item.value!
    }
  }
}

/** One TTS request the test answers chunk by chunk. */
interface TtsCall {
  sentence: string
  signal: AbortSignal
  chunk(durationMs: number, done?: boolean): void
  raw(clip: SpeechClip): void
  finish(): void
  fail(message: string): void
}

function harness() {
  const time = fakeClock()
  const feeds: TextFeed[] = []
  const tts: TtsCall[] = []
  const sent: Array<SpeechAudioMessage & { device: string; hints: SpeakerHints }> = []
  const ready: Array<{ job: SpeechJob; text: string }> = []
  const settled: Array<{ job: SpeechJob; outcome: SpeechOutcome }> = []
  const errors: Array<{ stage: string; message: string }> = []
  const connected = new Set(['laptop', 'hub'])
  let ids = 0
  let clips = 0
  const scheduler = createSpeechScheduler({
    clock: time.clock,
    newId: () => `u${++ids}`,
    text(job, signal) {
      const feed = new TextFeed(job, signal)
      feeds.push(feed)
      return feed.stream()
    },
    synthesize(sentence, onChunk, signal) {
      return new Promise<void>((resolve, reject) => {
        tts.push({
          sentence,
          signal,
          chunk(durationMs, done = true) {
            const clip: SpeechClip = { audio: `clip-${++clips}`, durationMs, done }
            onChunk(clip)
          },
          raw: onChunk,
          finish: resolve,
          fail: (message) => reject(new Error(message))
        })
      })
    },
    send(device, msg, hints) {
      if (!connected.has(device)) return undefined
      sent.push({ ...msg, device, hints })
      return `conn-${device}`
    },
    isConnected: (device) => connected.has(device),
    onTextReady: (job, text) => ready.push({ job, text }),
    onSettled: (job, outcome) => settled.push({ job, outcome }),
    onError: (_job, stage, err) => errors.push({ stage, message: (err as Error).message })
  })

  const job = (over: Partial<SpeechJobRequest> = {}): SpeechJobRequest => ({
    kind: 'summary',
    threadId: 't1',
    sourceText: 'source',
    deviceName: 'laptop',
    ...over
  })

  /** Answer one TTS call with a single clip. */
  async function speakCall(index: number, durationMs = 1000): Promise<void> {
    tts[index].chunk(durationMs, true)
    tts[index].finish()
    await settle()
  }

  async function played(device: string, utterance: string, index: number, outcome: 'ended' | 'stopped' = 'ended') {
    scheduler.played(device, { utterance, index, outcome })
    await settle()
  }

  const ends = () => settled.map((s) => `${s.job.id}:${s.outcome.end}`)
  const wire = () => sent.map((m) => `${m.utterance}#${m.chunk.index}${m.chunk.done ? '!' : ''}`)

  return { ...time, scheduler, feeds, tts, sent, ready, settled, errors, connected, job, speakCall, played, ends, wire }
}

describe('speech scheduler: one job at a time', () => {
  it('runs the LLM only when a job reaches the front', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 't1' }))
    h.scheduler.enqueue(h.job({ threadId: 't2' }))
    await settle()
    expect(h.feeds.map((f) => f.job.threadId)).toEqual(['t1'])

    h.feeds[0].push('First reply.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0)
    expect(h.feeds).toHaveLength(1)

    await h.played('laptop', 'u1', 0)
    expect(h.ends()).toEqual(['u1:played'])
    expect(h.feeds.map((f) => f.job.threadId)).toEqual(['t1', 't2'])
  })

  it('runs devices independently', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ deviceName: 'laptop' }))
    h.scheduler.enqueue(h.job({ deviceName: 'hub', threadId: 't2' }))
    await settle()
    expect(h.feeds).toHaveLength(2)
  })

  it('sends the contract message, then names the connection that spoke for the later clips', async () => {
    const h = harness()
    const id = h.scheduler.enqueue(h.job({ origin: 'conn-origin' }))
    await settle()
    h.feeds[0].push('One. Two.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0, 1500)
    await h.speakCall(1, 700)
    expect(h.sent[0]).toEqual({
      type: 'voice.tts.audio',
      threadId: 't1',
      text: 'One.',
      audio: 'clip-1',
      kind: 'summary',
      utterance: id,
      chunk: { index: 0, done: false },
      durationMs: 1500,
      device: 'laptop',
      hints: { origin: 'conn-origin' }
    })
    expect(h.sent[1]).toMatchObject({
      text: 'Two.',
      chunk: { index: 1, done: true },
      durationMs: 700,
      hints: { current: 'conn-laptop', origin: 'conn-origin' }
    })
  })

  it('starts each job without a current speaker', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 't1' }))
    h.scheduler.enqueue(h.job({ threadId: 't2', origin: 'conn-origin' }))
    for (const index of [0, 1]) {
      await settle()
      h.feeds[index].push('One.')
      h.feeds[index].end()
      await settle()
      await h.speakCall(index)
      await h.played('laptop', `u${index + 1}`, 0)
    }
    expect(h.sent.map((m) => m.hints)).toStrictEqual([
      { current: undefined, origin: undefined },
      { current: undefined, origin: 'conn-origin' }
    ])
  })
})

describe('speech scheduler: sentence pipeline', () => {
  it('sends the first sentence while the LLM is still writing', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('The build ', 'passed.', ' Now')
    await settle()
    expect(h.tts.map((c) => c.sentence)).toEqual(['The build passed.'])
    h.tts[0].chunk(900, false)
    expect(h.wire()).toEqual(['u1#0'])
    expect(h.ready).toEqual([])
  })

  it('does not split a number whose point ends a delta', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('It took 3.')
    await settle()
    expect(h.tts).toHaveLength(0)
    h.feeds[0].push('5 seconds.')
    h.feeds[0].end()
    await settle()
    expect(h.tts.map((c) => c.sentence)).toEqual(['It took 3.5 seconds.'])
  })

  it('splits several sentences from one delta and skips ones without a word', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('Done! ... Is it? Yes')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0)
    await h.speakCall(1)
    await h.speakCall(2)
    expect(h.tts.map((c) => c.sentence)).toEqual(['Done!', 'Is it?', 'Yes'])
  })

  it('synthesises strictly one sentence after another', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two. Three.')
    h.feeds[0].end()
    await settle()
    expect(h.tts).toHaveLength(1)
    h.tts[0].chunk(500, false)
    await settle()
    expect(h.tts).toHaveLength(1)
    await h.speakCall(0, 500)
    expect(h.tts.map((c) => c.sentence)).toEqual(['One.', 'Two.'])
  })

  it('reports the full text once the LLM finishes', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One.', ' Two.')
    h.feeds[0].end()
    await settle()
    expect(h.ready.map((r) => r.text)).toEqual(['One. Two.'])
  })

  it('stops pulling the LLM while two complete sentences wait', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. ', 'Two. ', 'Three. ', 'Four. ', 'Five. ')
    await settle()
    // One is with the TTS; Two and Three wait, so the pull stops there.
    expect(h.feeds[0].pulled).toBe(3)
    await h.speakCall(0, 500)
    expect(h.feeds[0].pulled).toBe(4)
  })
})

describe('speech scheduler: done flag', () => {
  it('holds a final chunk until the LLM shows whether more follows', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. ')
    await settle()
    await h.speakCall(0)
    expect(h.sent).toHaveLength(0)
    h.feeds[0].push('Two')
    await settle()
    expect(h.wire()).toEqual(['u1#0'])
  })

  it('marks the held chunk as the last one when the LLM ends there', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. ')
    await settle()
    await h.speakCall(0)
    h.feeds[0].end()
    await settle()
    expect(h.wire()).toEqual(['u1#0!'])
  })

  it('counts chunk index across the whole job', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two.')
    h.feeds[0].end()
    await settle()
    h.tts[0].chunk(600, false)
    h.tts[0].chunk(1200, true)
    h.tts[0].finish()
    await settle()
    h.tts[1].chunk(600, false)
    h.tts[1].chunk(1200, true)
    h.tts[1].finish()
    await settle()
    expect(h.wire()).toEqual(['u1#0', 'u1#1', 'u1#2', 'u1#3!'])
  })

  it('replaces an empty final chunk with a short silent last clip', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One.')
    h.feeds[0].end()
    await settle()
    h.tts[0].chunk(900, false)
    h.tts[0].raw({ audio: wav(0), durationMs: 0, done: true })
    h.tts[0].finish()
    await settle()
    expect(h.wire()).toEqual(['u1#0', 'u1#1!'])
    expect(h.sent[1].durationMs).toBe(10)
    expect(wavDurationMs(h.sent[1].audio)).toBe(10)
  })

  it('closes the utterance when the last sentence fails to synthesise', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0)
    h.tts[1].fail('engine down')
    await settle()
    expect(h.errors).toEqual([{ stage: 'tts', message: 'engine down' }])
    expect(h.wire()).toEqual(['u1#0', 'u1#1!'])
  })

  it('goes on to the next sentence after a TTS failure', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two.')
    h.feeds[0].end()
    await settle()
    h.tts[0].fail('engine busy')
    await settle()
    await h.speakCall(1)
    expect(h.wire()).toEqual(['u1#0!'])
    expect(h.sent[0].text).toBe('Two.')
  })

  it('settles a job silently when nothing could be synthesised', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One.')
    h.feeds[0].end()
    await settle()
    h.tts[0].fail('engine down')
    await settle()
    expect(h.sent).toHaveLength(0)
    expect(h.settled[0].outcome).toMatchObject({ end: 'silent', delivered: 0 })
  })

  it('speaks the complete sentences when the LLM fails mid-way', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Half a sen')
    await settle()
    h.feeds[0].fail('connection reset')
    await settle()
    await h.speakCall(0)
    expect(h.tts).toHaveLength(1)
    expect(h.wire()).toEqual(['u1#0!'])
    expect(h.errors).toEqual([{ stage: 'text', message: 'connection reset' }])
    expect(h.ready).toEqual([])
  })
})

describe('speech scheduler: SKIP', () => {
  for (const reply of ['SKIP', 'SKIP.', '"SKIP"', 'SKIP\nThe reply is short.', 'SKIP. Nothing to add.']) {
    it(`sends no audio for ${JSON.stringify(reply)}`, async () => {
      const h = harness()
      h.scheduler.enqueue(h.job())
      await settle()
      h.feeds[0].push(reply)
      h.feeds[0].end()
      await settle()
      expect(h.tts).toHaveLength(0)
      expect(h.sent).toHaveLength(0)
      expect(h.ready).toEqual([])
      expect(h.settled[0].outcome).toMatchObject({ end: 'silent', delivered: 0 })
    })
  }

  it('aborts the LLM as soon as the first sentence says SKIP', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('SKIP. ', 'more')
    await settle()
    expect(h.feeds[0].signal.aborted).toBe(true)
    expect(h.ends()).toEqual(['u1:silent'])
  })

  it('speaks a word that merely starts with skip', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('Skipping the cache fixed it.')
    h.feeds[0].end()
    await settle()
    expect(h.tts.map((c) => c.sentence)).toEqual(['Skipping the cache fixed it.'])
  })

  for (const [name, act] of [
    ['says SKIP', (f: TextFeed) => (f.push('SKIP'), f.end())],
    ['returns nothing', (f: TextFeed) => f.end()],
    ['fails', (f: TextFeed) => f.fail('llm down')]
  ] as const) {
    it(`speaks the fallback text when the LLM ${name}`, async () => {
      const h = harness()
      h.scheduler.enqueue(h.job({ kind: 'speak', fallbackText: 'The original words. And more.' }))
      await settle()
      act(h.feeds[0])
      await settle()
      await h.speakCall(0)
      await h.speakCall(1)
      expect(h.tts.map((c) => c.sentence)).toEqual(['The original words.', 'And more.'])
      expect(h.wire()).toEqual(['u1#0', 'u1#1!'])
    })
  }
})

describe('speech scheduler: lookahead by audio seconds', () => {
  async function loaded() {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two. Three. Four. Five.')
    h.feeds[0].end()
    await settle()
    return h
  }

  it('synthesises ahead until the target is buffered, then waits for a report', async () => {
    const h = await loaded()
    await h.speakCall(0, 2500) // playing
    await h.speakCall(1, 2500) // 2.5 s ahead
    await h.speakCall(2, 2500) // 5 s ahead: over the target
    expect(h.tts).toHaveLength(3)
    await h.played('laptop', 'u1', 0) // 2.5 s ahead again
    expect(h.tts).toHaveLength(4)
  })

  it('does not wait for a long clip to finish before preparing the next one', async () => {
    const h = await loaded()
    await h.speakCall(0, 6000)
    expect(SPEECH_TIMING.targetAheadMs).toBe(4000)
    expect(h.tts).toHaveLength(2)
    await h.speakCall(1, 6000)
    expect(h.tts).toHaveLength(2)
  })

  it('takes a later report as covering the clips before it', async () => {
    const h = await loaded()
    await h.speakCall(0, 2500)
    await h.speakCall(1, 2500)
    await h.speakCall(2, 2500)
    await h.played('laptop', 'u1', 2)
    await h.speakCall(3, 2500)
    await h.speakCall(4, 2500)
    await h.played('laptop', 'u1', 4)
    expect(h.ends()).toEqual(['u1:played'])
  })

  it('ignores reports from another device, another utterance, or an unsent clip', async () => {
    const h = await loaded()
    await h.speakCall(0, 2500)
    await h.speakCall(1, 2500)
    await h.speakCall(2, 2500)
    await h.played('hub', 'u1', 0)
    await h.played('laptop', 'nope', 0)
    await h.played('laptop', 'u1', 40)
    expect(h.tts).toHaveLength(3)
  })
})

describe('speech scheduler: missing reports', () => {
  async function oneClip(durationMs = 2000) {
    const h = harness()
    h.scheduler.enqueue(h.job())
    h.scheduler.enqueue(h.job({ threadId: 't2' }))
    await settle()
    h.feeds[0].push('One.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0, durationMs)
    return h
  }

  it('counts a clip as played after its duration plus five seconds', async () => {
    const h = await oneClip(2000)
    await h.advance(6999)
    expect(h.settled).toHaveLength(0)
    await h.advance(1)
    expect(h.ends()).toEqual(['u1:played'])
    expect(h.feeds).toHaveLength(2)
  })

  it('allows a silent player the grace once, not once for every buffered clip', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two. Three.')
    h.feeds[0].end()
    await settle()
    for (const i of [0, 1, 2]) await h.speakCall(i, 2000)
    // 6 s of audio, sent at once: counted 5 s after it would have played out.
    await h.advance(10_999)
    expect(h.settled).toHaveLength(0)
    await h.advance(1)
    expect(h.ends()).toEqual(['u1:played'])
  })

  it('allows a clip sent after the buffer ran empty its whole length and the grace', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0, 2000)
    await h.advance(30_000) // clip 0 counted long ago; the second sentence is still in synthesis
    await h.speakCall(1, 2000)
    await h.advance(6999)
    expect(h.settled).toHaveLength(0)
    await h.advance(1)
    expect(h.ends()).toEqual(['u1:played'])
  })

  it('times each clip from the report of the clip before', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0, 2000)
    await h.speakCall(1, 2000)
    await h.advance(6000)
    await h.played('laptop', 'u1', 0)
    await h.advance(6999)
    expect(h.settled).toHaveLength(0)
    await h.advance(1)
    expect(h.ends()).toEqual(['u1:played'])
  })

  it('accepts reports that arrive a little early or late', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two. Three.')
    h.feeds[0].end()
    await settle()
    for (const i of [0, 1, 2]) await h.speakCall(i, 2000)

    await h.advance(1500) // before the clip's audio can have finished
    await h.played('laptop', 'u1', 0)
    await h.advance(6900) // late, inside the grace
    await h.played('laptop', 'u1', 1)
    await h.advance(6900)
    expect(h.settled).toHaveLength(0)
    await h.played('laptop', 'u1', 2)
    expect(h.ends()).toEqual(['u1:played'])
  })

  it('ignores a report for a clip the timeout already counted, without restarting the clock', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. Two.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0, 2000)
    await h.speakCall(1, 2000)
    await h.advance(7000) // clip 0 counted
    await h.advance(1000)
    await h.played('laptop', 'u1', 0)
    await h.advance(999)
    expect(h.settled).toHaveLength(0)
    await h.advance(1)
    expect(h.ends()).toEqual(['u1:played'])
  })

  it('does not time out while the device captures speech, and starts over afterwards', async () => {
    const h = await oneClip(2000)
    await h.advance(3000)
    h.scheduler.capture('laptop', true)
    await h.advance(600_000)
    expect(h.settled).toHaveLength(0)
    h.scheduler.capture('laptop', false)
    await h.advance(6999)
    expect(h.settled).toHaveLength(0)
    await h.advance(1)
    expect(h.ends()).toEqual(['u1:played'])
  })

  it('does not arm the timeout for a clip sent during a capture', async () => {
    const h = harness()
    h.scheduler.capture('laptop', true)
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0, 1000)
    await h.advance(60_000)
    expect(h.settled).toHaveLength(0)
  })

  it('drops a job when no connection exists under the name', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ deviceName: 'gone' }))
    await settle()
    expect(h.feeds).toHaveLength(0)
    expect(h.settled[0].outcome).toMatchObject({ end: 'unreachable', delivered: 0 })
  })

  it('drops a job when the device disappears before a clip goes out', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One.')
    h.feeds[0].end()
    await settle()
    h.connected.delete('laptop')
    await h.speakCall(0)
    expect(h.settled[0].outcome).toMatchObject({ end: 'unreachable', delivered: 0 })
    expect(h.tts[0].signal.aborted).toBe(true)
  })

  it('drops a job whose device closed, when its report is overdue', async () => {
    const h = await oneClip(2000)
    h.connected.delete('laptop')
    await h.advance(7000)
    expect(h.settled[0].outcome).toMatchObject({ end: 'unreachable', delivered: 1 })
  })

  it('gives up on a silent LLM and runs the next job', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    h.scheduler.enqueue(h.job({ threadId: 't2' }))
    await h.advance(SPEECH_TIMING.textIdleMs)
    expect(h.feeds[0].signal.aborted).toBe(true)
    expect(h.errors[0].stage).toBe('text')
    expect(h.ends()).toEqual(['u1:silent'])
    expect(h.feeds).toHaveLength(2)
  })

  it('does not count the time the LLM stream is held back as silence', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One. ', 'Two. ', 'Three. ')
    await settle()
    // Synthesis outlasts the LLM idle limit while the pull is paused.
    await h.advance(SPEECH_TIMING.textIdleMs * 2)
    expect(h.errors).toEqual([])
    expect(h.feeds[0].signal.aborted).toBe(false)
  })

  it('gives up on a TTS request that stays silent', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    h.scheduler.enqueue(h.job({ threadId: 't2' }))
    await settle()
    h.feeds[0].push('One.')
    h.feeds[0].end()
    await h.advance(SPEECH_TIMING.ttsIdleMs)
    expect(h.tts[0].signal.aborted).toBe(true)
    expect(h.errors[0].stage).toBe('tts')
    expect(h.feeds).toHaveLength(2)
  })
})

describe('speech scheduler: stop', () => {
  async function playing() {
    const h = harness()
    h.scheduler.enqueue(h.job())
    h.scheduler.enqueue(h.job({ threadId: 't2' }))
    h.scheduler.enqueue(h.job({ threadId: 't3' }))
    await settle()
    h.feeds[0].push('One. ', 'Two. ')
    await settle()
    h.tts[0].chunk(1000, false)
    return h
  }

  it('aborts the LLM and the TTS of the active job and starts the next', async () => {
    const h = await playing()
    h.scheduler.stop('laptop')
    await settle()
    expect(h.feeds[0].signal.aborted).toBe(true)
    expect(h.tts[0].signal.aborted).toBe(true)
    expect(h.ends()).toEqual(['u1:stopped'])
    expect(h.feeds.map((f) => f.job.threadId)).toEqual(['t1', 't2'])
  })

  it('sends nothing more from a stopped job', async () => {
    const h = await playing()
    h.scheduler.stop('laptop')
    h.tts[0].chunk(1000, true)
    h.feeds[0].push('Three.')
    await settle()
    expect(h.wire()).toEqual(['u1#0'])
  })

  it('does nothing when nothing is active', async () => {
    const h = harness()
    h.scheduler.stop('laptop')
    h.scheduler.enqueue(h.job())
    await settle()
    expect(h.feeds).toHaveLength(1)
  })

  it('treats a stopped report as a cut job and starts the next', async () => {
    const h = await playing()
    await h.played('laptop', 'u1', 0, 'stopped')
    await settle()
    expect(h.ends()).toEqual(['u1:stopped'])
    expect(h.feeds[0].signal.aborted).toBe(true)
    expect(h.feeds.map((f) => f.job.threadId)).toEqual(['t1', 't2'])
  })

  it('ignores the stopped report that follows a stop', async () => {
    const h = await playing()
    h.scheduler.stop('laptop')
    await h.played('laptop', 'u1', 0, 'stopped')
    expect(h.feeds[1].signal.aborted).toBe(false)
    expect(h.ends()).toEqual(['u1:stopped'])
  })
})

describe('speech scheduler: mute', () => {
  it('drops the active and waiting jobs, accepts none, and plays no backlog', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    h.scheduler.enqueue(h.job({ threadId: 't2' }))
    await settle()
    h.scheduler.mute('laptop', true)
    await settle()
    expect(h.feeds[0].signal.aborted).toBe(true)
    expect(h.ends().sort()).toEqual(['u1:muted', 'u2:muted'])
    expect(h.scheduler.isMuted('laptop')).toBe(true)
    expect(h.scheduler.enqueue(h.job({ threadId: 't3' }))).toBeUndefined()
    h.scheduler.mute('laptop', false)
    await settle()
    expect(h.feeds).toHaveLength(1)
    expect(h.scheduler.enqueue(h.job({ threadId: 't4' }))).toBeDefined()
    await settle()
    expect(h.feeds.map((f) => f.job.threadId)).toEqual(['t1', 't4'])
  })

  it('leaves other devices alone', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ deviceName: 'hub' }))
    await settle()
    h.scheduler.mute('laptop', true)
    expect(h.feeds[0].signal.aborted).toBe(false)
  })
})

describe('speech scheduler: priority, stale acks, thread drop', () => {
  it('puts an ack ahead of waiting summaries without interrupting the active job', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    h.scheduler.enqueue(h.job({ threadId: 'b' }))
    await settle()
    h.scheduler.enqueue(h.job({ threadId: 'c', kind: 'ack' }))
    h.scheduler.enqueue(h.job({ threadId: 'd', kind: 'speak' }))
    await settle()
    expect(h.feeds[0].signal.aborted).toBe(false)
    for (let i = 0; i < 4; i++) {
      h.feeds[i].push('Words.')
      h.feeds[i].end()
      await settle()
      await h.speakCall(i)
      await h.played('laptop', h.feeds[i].job.id, 0)
    }
    expect(h.feeds.map((f) => f.job.threadId)).toEqual(['a', 'c', 'd', 'b'])
  })

  it('queues a notification like a summary: behind acks and "Play aloud", in turn with replies', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    await settle()
    h.scheduler.enqueue(h.job({ threadId: 'note', kind: 'notify' }))
    h.scheduler.enqueue(h.job({ threadId: 'b' }))
    h.scheduler.enqueue(h.job({ threadId: 'c', kind: 'ack' }))
    h.scheduler.enqueue(h.job({ threadId: 'd', kind: 'speak' }))
    await settle()
    expect(h.feeds[0].signal.aborted).toBe(false)
    for (let i = 0; i < 5; i++) {
      h.feeds[i].push('Words.')
      h.feeds[i].end()
      await settle()
      await h.speakCall(i)
      await h.played('laptop', h.feeds[i].job.id, 0)
    }
    expect(h.feeds.map((f) => f.job.threadId)).toEqual(['a', 'c', 'd', 'note', 'b'])
  })

  it('reads a notification that opens with the word an LLM uses to say nothing', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ kind: 'notify' }))
    await settle()
    h.feeds[0].push('Skip.\nThe flaky test is off.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0)
    expect(h.tts.map((call) => call.sentence)).toEqual(['Skip.', 'The flaky test is off.'])
  })

  it('keeps a thread’s waiting notification when the thread’s jobs drop', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    await settle()
    h.scheduler.enqueue(h.job({ threadId: 'a', kind: 'notify' }))
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    h.scheduler.dropThread('a')
    expect(h.ends()).toEqual(['u3:dropped'])
  })

  it('drops an ack whose summary is already waiting', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    await settle()
    h.scheduler.enqueue(h.job({ threadId: 'b', kind: 'ack' }))
    h.scheduler.enqueue(h.job({ threadId: 'b' }))
    h.scheduler.stop('laptop')
    await settle()
    expect(h.ends()).toEqual(['u1:stopped', 'u2:stale'])
    expect(h.feeds.map((f) => f.job.id)).toEqual(['u1', 'u3'])
  })

  it('drops an ack whose summary already ran on another device', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    await settle()
    h.scheduler.enqueue(h.job({ threadId: 'b', kind: 'ack' }))
    h.scheduler.enqueue(h.job({ threadId: 'b', deviceName: 'hub' }))
    await settle()
    h.scheduler.stop('laptop')
    await settle()
    expect(h.ends()).toContain('u2:stale')
  })

  it('keeps an ack for a newer message while an older summary of that thread waits', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    await settle()
    h.scheduler.enqueue(h.job({ threadId: 'b' }))
    h.scheduler.enqueue(h.job({ threadId: 'b', kind: 'ack' }))
    h.scheduler.stop('laptop')
    await settle()
    expect(h.feeds.map((f) => f.job.id)).toEqual(['u1', 'u3'])
  })

  it('cancels an active ack that has said nothing when its summary arrives', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ kind: 'ack' }))
    await settle()
    h.scheduler.enqueue(h.job())
    await settle()
    expect(h.feeds[0].signal.aborted).toBe(true)
    expect(h.ends()).toEqual(['u1:stale'])
    expect(h.feeds.map((f) => f.job.id)).toEqual(['u1', 'u2'])
  })

  it('lets an ack that is already speaking finish', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ kind: 'ack' }))
    await settle()
    h.feeds[0].push('On it.')
    h.feeds[0].end()
    await settle()
    h.tts[0].chunk(800, false)
    h.scheduler.enqueue(h.job())
    await settle()
    expect(h.feeds[0].signal.aborted).toBe(false)
    expect(h.tts[0].signal.aborted).toBe(false)
  })

  it('drops the waiting jobs of a thread and leaves the active one', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    await settle()
    h.scheduler.enqueue(h.job({ threadId: 'a' }))
    h.scheduler.enqueue(h.job({ threadId: 'b' }))
    h.scheduler.enqueue(h.job({ threadId: 'a', deviceName: 'hub' }))
    h.scheduler.enqueue(h.job({ threadId: 'a', deviceName: 'hub' }))
    await settle()
    h.scheduler.dropThread('a')
    expect(h.ends().sort()).toEqual(['u2:dropped', 'u5:dropped'])
    expect(h.feeds[0].signal.aborted).toBe(false)
  })

  it('settles every job once on shutdown and leaves no timer', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    h.scheduler.enqueue(h.job({ threadId: 't2' }))
    await settle()
    h.feeds[0].push('One.')
    h.feeds[0].end()
    await settle()
    await h.speakCall(0)
    h.scheduler.shutdown()
    await settle()
    expect(h.ends().sort()).toEqual(['u1:shutdown', 'u2:shutdown'])
    expect(h.pending()).toBe(0)
    expect(h.scheduler.enqueue(h.job())).toBeUndefined()
  })
})

describe('wavDurationMs', () => {
  it('reads the length from the header', () => {
    expect(wavDurationMs(wav(36000))).toBe(1500)
  })

  it('uses the bytes present when the header overstates them', () => {
    const buf = Buffer.from(wav(24000), 'base64')
    buf.writeUInt32LE(0xffffffff, 40)
    expect(wavDurationMs(buf.toString('base64'))).toBe(1000)
  })

  it('answers undefined for anything that is not a WAV', () => {
    expect(wavDurationMs('clip-1')).toBeUndefined()
    expect(wavDurationMs('')).toBeUndefined()
  })

  it('wins over the duration the TTS reported', async () => {
    const h = harness()
    h.scheduler.enqueue(h.job())
    await settle()
    h.feeds[0].push('One.')
    h.feeds[0].end()
    await settle()
    // The TTS reports its wall time; the clip itself holds 1.5 s of audio.
    h.tts[0].raw({ audio: wav(36000), durationMs: 400, done: true })
    h.tts[0].finish()
    await settle()
    expect(h.sent[0].durationMs).toBe(1500)
  })
})
