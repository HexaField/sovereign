import { describe, it, expect } from 'vitest'
import { createThreadOpenTiming, type ThreadOpenReport } from './load-timing.js'

function setup() {
  let clock = 0
  const sent: ThreadOpenReport[] = []
  const timing = createThreadOpenTiming(
    'open',
    (r) => sent.push(r),
    () => clock
  )
  return { timing, sent, at: (ms: number) => (clock = ms) }
}

describe('thread open timing', () => {
  it('reports the breakdown once, after both the turns and the replay painted', () => {
    const { timing, sent, at } = setup()
    timing.historyStarted()
    at(40)
    timing.historyReceived(1800)
    at(52)
    timing.historyParsed()
    at(300)
    timing.replayRendered(200)
    expect(sent).toHaveLength(0)
    at(900)
    timing.historyRendered(140)
    expect(sent).toEqual([
      {
        reason: 'open',
        totalMs: 900,
        historyMs: 40,
        historyChars: 1800,
        parseMs: 12,
        renderMs: 848,
        turns: 140,
        replayMs: 300,
        replayItems: 200,
        failures: 0,
        hidden: false
      }
    ])
  })

  it('counts failed requests and still reports when the retries run out', () => {
    const { timing, sent, at } = setup()
    timing.historyStarted()
    timing.historyFailed()
    timing.historyFailed()
    timing.replayRendered(0)
    expect(sent).toHaveLength(0)
    at(6000)
    timing.historySettled()
    expect(sent[0]).toMatchObject({ totalMs: 6000, failures: 2 })
  })
})
