// The history log sync reads only what a transcript gained since its last sync.
// Its contract is the log a whole-transcript sync after the same results gives.

import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { historyLogPath, mergeIntoHistoryLog, readHistoryLog } from '../history-log.js'
import { createHistorySync } from './history-sync.js'
import { parseClaudeCodeTurns } from './history.js'
import { readAll, transcriptLines } from './transcript-testing.js'

const KEY = 'thread-1'
let dir: string
let file: string
let dataDir: string
let fullDir: string

beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'sov-cc-sync-'))
  file = join(dir, 'session.jsonl')
  dataDir = join(dir, 'incremental')
  fullDir = join(dir, 'full')
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** The sync as it was: parse the whole transcript, merge every turn. */
function fullSync(transcript = file) {
  const turns = parseClaudeCodeTurns(readAll(transcript))
  mergeIntoHistoryLog(
    fullDir,
    KEY,
    turns.map(({ role, content, timestamp }) => ({ role, content, timestamp }))
  )
}

const log = () => readHistoryLog(dataDir, KEY)
const expectSameLog = (note?: string) => expect(log(), note).toEqual(readHistoryLog(fullDir, KEY))

/** Count the bytes read and files opened from here on. */
function watchReads() {
  const seen = { opens: 0, bytes: 0 }
  const open = fs.promises.open
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    const handle = await open(...args)
    seen.opens++
    const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>
    handle.read = (async (...a: unknown[]) => {
      const result = await read(...a)
      seen.bytes += result.bytesRead
      return result
    }) as unknown as typeof handle.read
    return handle
  })
  return seen
}

describe('createHistorySync', () => {
  it('gives the log a full sync gives, wherever the appends cut the transcript', async () => {
    const text = transcriptLines(150).join('\n') + '\n'
    for (const step of [701, 2_963, 17_001]) {
      fs.rmSync(dataDir, { recursive: true, force: true })
      fs.rmSync(fullDir, { recursive: true, force: true })
      fs.writeFileSync(file, '')
      const sync = createHistorySync(dataDir)
      // Cuts fall mid-line and mid-round.
      for (let at = 0; at < text.length; at += step) {
        fs.appendFileSync(file, text.slice(at, at + step))
        await sync(KEY, file)
        fullSync()
        expectSameLog(`step ${step} at ${at}`)
      }
      expect(log().length).toBeGreaterThan(250)
    }
  })

  it('gives the same log from one sync of a whole transcript, and leaves the event loop free', async () => {
    fs.writeFileSync(file, transcriptLines(300, 2_000).join('\n') + '\n')
    let ran = false
    setImmediate(() => (ran = true))
    await createHistorySync(dataDir)(KEY, file)
    expect(ran).toBe(true)
    fullSync()
    expectSameLog()
  })

  it('reads only the end of the transcript after the first sync', async () => {
    const lines = transcriptLines(600, 4_000)
    fs.writeFileSync(file, lines.slice(0, -40).join('\n') + '\n')
    const sync = createHistorySync(dataDir)
    await sync(KEY, file)
    fullSync()
    fs.appendFileSync(file, lines.slice(-40).join('\n') + '\n')
    const seen = watchReads()
    await sync(KEY, file)
    expect(seen.bytes).toBeGreaterThan(0)
    expect(seen.bytes).toBeLessThan(fs.statSync(file).size / 10)
    fullSync()
    expectSameLog()
  })

  it('reads nothing when the transcript has no new bytes', async () => {
    fs.writeFileSync(file, transcriptLines(5).join('\n') + '\n')
    const sync = createHistorySync(dataDir)
    await sync(KEY, file)
    const seen = watchReads()
    await sync(KEY, file)
    expect(seen).toEqual({ opens: 0, bytes: 0 })
  })

  const entry = (role: 'user' | 'assistant', text: string, at: number) =>
    JSON.stringify({
      type: role,
      message: { role, content: [{ type: 'text', text }] },
      timestamp: new Date(Date.UTC(2026, 0, 1) + at * 60_000).toISOString()
    }) + '\n'
  const exchange = (tag: string, at: number) =>
    entry('user', `ask ${tag}`, at) + entry('assistant', `did ${tag}`, at + 1)

  it.each([
    [
      'rewritten in place and longer',
      () => fs.writeFileSync(file, exchange('x', 100) + exchange('y', 102) + exchange('z', 104))
    ],
    ['shrunk', () => fs.writeFileSync(file, exchange('x', 100))],
    [
      'replaced by another file',
      () => {
        fs.writeFileSync(`${file}.new`, exchange('x', 100) + exchange('y', 102) + exchange('z', 104))
        fs.renameSync(`${file}.new`, file)
      }
    ]
  ])('reads the whole transcript again when it is %s', async (_, change) => {
    fs.writeFileSync(file, exchange('a', 0) + exchange('b', 2))
    const sync = createHistorySync(dataDir)
    await sync(KEY, file)
    fullSync()
    change()
    await sync(KEY, file)
    fullSync()
    expectSameLog()
    expect(log().map((m: any) => m.content)).toContain('ask x')
  })

  it('reads a new session file from its start', async () => {
    fs.writeFileSync(file, exchange('a', 0) + exchange('b', 2))
    const sync = createHistorySync(dataDir)
    await sync(KEY, file)
    fullSync()
    const next = join(dir, 'next.jsonl')
    fs.writeFileSync(next, exchange('x', 100) + exchange('y', 102) + exchange('z', 104))
    await sync(KEY, next)
    fullSync(next)
    expectSameLog()
    expect(log()).toHaveLength(10)
  })

  it('syncs again what it could not write to the log', async () => {
    fs.writeFileSync(file, exchange('a', 0))
    const sync = createHistorySync(dataDir)
    // A directory where the log belongs: the append fails.
    fs.mkdirSync(historyLogPath(dataDir, KEY), { recursive: true })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await sync(KEY, file)
    fs.rmdirSync(historyLogPath(dataDir, KEY))
    fs.appendFileSync(file, exchange('b', 2))
    await sync(KEY, file)
    fullSync()
    expectSameLog()
  })

  it('runs overlapping syncs of a session one after the other', async () => {
    fs.writeFileSync(file, transcriptLines(50).join('\n') + '\n')
    const sync = createHistorySync(dataDir)
    await Promise.all([sync(KEY, file), sync(KEY, file), sync(KEY, file)])
    fullSync()
    expectSameLog()
  })

  it('ignores a missing transcript', async () => {
    await createHistorySync(dataDir)(KEY, file)
    expect(log()).toEqual([])
  })
})
