// readClaudeCodePage reads a transcript from its end. Its contract is the page
// a parse of the whole transcript would give.

import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { latestUsageFromFile, parseClaudeCodeTurns, readClaudeCodePage, RECENT_MESSAGE_WINDOW } from './history.js'
import { readAll, transcriptLines } from './transcript-testing.js'

let dir: string
beforeAll(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'sov-cc-page-'))
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

/** `transcriptLines` written to a file. */
function transcript(name: string, rounds: number, pad = 200): string {
  const file = join(dir, `${name}.jsonl`)
  fs.writeFileSync(file, transcriptLines(rounds, pad).join('\n') + '\n')
  return file
}

/** What getHistory did when it parsed first and cut afterwards. */
function reference(file: string, opts: { before?: number; limit?: number }) {
  const all = readAll(file)
  const windowed = !opts.before && all.length > RECENT_MESSAGE_WINDOW
  let turns = parseClaudeCodeTurns(opts.before ? all : all.slice(-RECENT_MESSAGE_WINDOW))
  if (opts.before) turns = turns.filter((t) => t.timestamp < opts.before!)
  const limit = opts.limit ?? (opts.before ? 50 : turns.length)
  return { turns: turns.length > limit ? turns.slice(-limit) : turns, hasMore: turns.length > limit || windowed }
}

describe('readClaudeCodePage', () => {
  it('matches a whole-file parse for limit and cursor pages', async () => {
    const file = transcript('pages', 150)
    const every = parseClaudeCodeTurns(readAll(file))
    for (const limit of [undefined, 1, 5, 50, 10_000]) {
      expect(await readClaudeCodePage(file, { limit })).toEqual(reference(file, { limit }))
    }
    // Every cursor a client could hold, and some between turns.
    for (let i = 0; i < every.length; i += 3) {
      for (const before of [every[i].timestamp, every[i].timestamp + 1]) {
        for (const limit of [undefined, 4]) {
          expect(await readClaudeCodePage(file, { before, limit }), `before turn ${i} limit ${limit}`).toEqual(
            reference(file, { before, limit })
          )
        }
      }
    }
  })

  it('keeps the recent-message window and its hasMore when the file holds more', async () => {
    const file = transcript('window', 700)
    expect(readAll(file).length).toBeGreaterThan(RECENT_MESSAGE_WINDOW)
    const first = await readClaudeCodePage(file, {})
    expect(first).toEqual(reference(file, {}))
    expect(first.hasMore).toBe(true)
    expect(await readClaudeCodePage(file, { limit: 100_000 })).toEqual(reference(file, { limit: 100_000 }))
    expect(await readClaudeCodePage(file, { limit: 50 })).toEqual(reference(file, { limit: 50 }))
    // "Load older" from the first page reaches past the window.
    const before = first.turns[0].timestamp
    expect(await readClaudeCodePage(file, { before, limit: 50 })).toEqual(reference(file, { before, limit: 50 }))
  })

  it('reads only the tail of a large file for a limit page', async () => {
    const file = transcript('tail', 600, 4_000)
    expect(fs.statSync(file).size).toBeGreaterThan(3_000_000)
    let bytes = 0
    const open = fs.promises.open
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>
      handle.read = (async (...a: unknown[]) => {
        const result = await read(...a)
        bytes += result.bytesRead
        return result
      }) as unknown as typeof handle.read
      return handle
    })
    try {
      expect((await readClaudeCodePage(file, { limit: 20 })).turns).toHaveLength(20)
    } finally {
      spy.mockRestore()
    }
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThan(1_000_000)
  })
})

describe('latestUsageFromFile', () => {
  const assistant = (input: number, text = 'x') =>
    JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
        usage: { input_tokens: input, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 }
      }
    })
  const filler = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'the "usage" word '.repeat(60_000) }
  })

  it('finds the last usage far from the end', async () => {
    const file = join(dir, 'far.jsonl')
    fs.writeFileSync(file, [assistant(1), assistant(77), filler, filler, filler, 'not json "usage"'].join('\n') + '\n')
    expect(await latestUsageFromFile(file)).toEqual({ inputTokens: 77, outputTokens: 2, cacheRead: 3, cacheWrite: 4 })
  })

  it('returns zeros for a file with no usage and for a missing file', async () => {
    const file = join(dir, 'none.jsonl')
    fs.writeFileSync(file, [filler, filler].join('\n') + '\n')
    const zeros = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 }
    expect(await latestUsageFromFile(file)).toEqual(zeros)
    expect(await latestUsageFromFile(join(dir, 'missing.jsonl'))).toEqual(zeros)
  })

  it('leaves the event loop free', async () => {
    const file = join(dir, 'loop.jsonl')
    fs.writeFileSync(file, [assistant(5), filler, filler].join('\n') + '\n')
    let ran = false
    setImmediate(() => (ran = true))
    await latestUsageFromFile(file)
    expect(ran).toBe(true)
  })
})
