import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readLines, readLinesFromEnd, readRecentMessages } from './jsonl.js'

const keep = (entry: any) => (entry.type === 'message' ? { n: entry.n, text: entry.text } : null)
const message = (n: number, text = `m${n}`) => JSON.stringify({ type: 'message', n, text })
const other = (n: number) => JSON.stringify({ type: 'summary', n })

/** What a parse of the whole file gives. */
const readAllMessages = (file: string) =>
  fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .flatMap((line) => {
      try {
        const msg = keep(JSON.parse(line))
        return msg ? [msg] : []
      } catch {
        return []
      }
    })

describe('jsonl tail reading', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'sov-jsonl-'))
    file = join(dir, 's.jsonl')
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** The contract: the last `limit` of what a full read returns. */
  async function expectTail(limit: number) {
    const all = readAllMessages(file)
    expect(await readRecentMessages(file, limit, keep)).toEqual({
      messages: all.slice(-limit),
      hasMore: all.length > limit
    })
  }

  it('returns every message of a file shorter than the limit', async () => {
    fs.writeFileSync(file, [message(1), other(2), 'not json', '', message(3)].join('\n') + '\n')
    await expectTail(10)
    await expectTail(2)
    await expectTail(1)
  })

  it('reads an empty file and a file without a trailing newline', async () => {
    fs.writeFileSync(file, '')
    await expectTail(5)
    fs.writeFileSync(file, [message(1), message(2)].join('\n'))
    await expectTail(1)
    await expectTail(5)
  })

  it('keeps lines longer than a read chunk and multi-byte characters across chunk borders', async () => {
    const lines: string[] = []
    for (let n = 0; n < 40; n++) {
      // 3-byte characters: a chunk border falls inside one for some of these.
      lines.push(message(n, '✓'.repeat(n % 5 === 0 ? 300_000 + n : 5_000 + n)))
      lines.push(other(n))
    }
    fs.writeFileSync(file, lines.join('\n') + '\n')
    for (const limit of [1, 3, 17, 39, 40, 41]) await expectTail(limit)
  })

  it('still finds `limit` messages when most lines normalize to nothing', async () => {
    const dropped = JSON.stringify({ type: 'user', pad: 'x'.repeat(2_000) })
    const lines = [message(1), message(2), ...Array.from({ length: 600 }, () => dropped), message(3)]
    fs.writeFileSync(file, lines.join('\n') + '\n')
    await expectTail(2)
    await expectTail(3)
  })

  it('rejects for a missing file', async () => {
    await expect((async () => readRecentMessages(join(dir, 'missing'), 5, keep))()).rejects.toThrow()
  })

  it('leaves the event loop free while it reads', async () => {
    fs.writeFileSync(file, Array.from({ length: 3_000 }, (_, n) => message(n, 'x'.repeat(1_000))).join('\n'))
    let ran = false
    setImmediate(() => (ran = true))
    await readRecentMessages(file, 2_000, keep)
    expect(ran).toBe(true)
  })

  it('reads no further than the lines asked for', async () => {
    fs.writeFileSync(file, Array.from({ length: 8_000 }, (_, n) => message(n, 'x'.repeat(1_000))).join('\n'))
    let bytes = 0
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args)
      const read = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>
      handle.read = (async (...a: unknown[]) => {
        const result = await read(...a)
        bytes += result.bytesRead
        return result
      }) as unknown as typeof handle.read
      return handle
    })
    expect((await readRecentMessages(file, 10, keep)).messages.map((m) => m.n)).toEqual(
      Array.from({ length: 10 }, (_, i) => 7_990 + i)
    )
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThan(600_000)
  })

  it('yields the lines of a byte range in order, each with its offset', async () => {
    const long = '✓'.repeat(300_000)
    fs.writeFileSync(file, `a\n\nbb\n${long}\nd`)
    const size = fs.statSync(file).size
    const read = async (start: number, end: number) => {
      const handle = await fs.promises.open(file, 'r')
      try {
        const out: { line: string; offset: number }[] = []
        for await (const l of readLines(handle, start, end)) out.push(l)
        return out
      } finally {
        await handle.close()
      }
    }
    expect(await read(0, size)).toEqual([
      { line: 'a', offset: 0 },
      { line: 'bb', offset: 3 },
      { line: long, offset: 6 },
      { line: 'd', offset: size - 1 }
    ])
    expect(await read(3, 6)).toEqual([{ line: 'bb', offset: 3 }])
    expect(await read(size, size)).toEqual([])
  })

  it('yields the lines of a file last first', async () => {
    fs.writeFileSync(file, 'a\n\nbb\n' + 'c'.repeat(600_000) + '\nd')
    const lines: string[] = []
    for await (const line of readLinesFromEnd(file)) lines.push(line)
    expect(lines).toEqual(['d', 'c'.repeat(600_000), 'bb', 'a'])
  })
})
