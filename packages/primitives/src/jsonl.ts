// Generic JSONL read helpers — used by any backend that persists session history
// as newline-delimited JSON. Each backend brings its own `normalize` function to
// project a raw JSONL entry into a normalized ChatMessage record.

import fs from 'node:fs'

export type Normalizer = (entry: any) => any | null

const CHUNK = 256 * 1024
const NEWLINE = 0x0a

/**
 * The non-empty lines of a file, last line first. Reads backwards in chunks and
 * only as far as the caller iterates, so a caller that wants the tail of a large
 * file pays for the tail alone, and the event loop runs between chunks.
 * Rejects when the file cannot be opened.
 */
export async function* readLinesFromEnd(filePath: string): AsyncGenerator<string> {
  const handle = await fs.promises.open(filePath, 'r')
  try {
    let pos = (await handle.stat()).size
    // Pieces of the line that starts in a chunk not read yet, latest piece first.
    let partial: Buffer[] = []
    // Lines split on the newline byte, which never occurs inside a UTF-8 character.
    const join = (head: Buffer): string => {
      const line = partial.length ? Buffer.concat([head, ...partial.reverse()]) : head
      partial = []
      return line.toString('utf-8')
    }
    while (pos > 0) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, pos))
      pos -= buf.length
      for (let filled = 0; filled < buf.length; ) {
        const { bytesRead } = await handle.read(buf, filled, buf.length - filled, pos + filled)
        if (!bytesRead) throw new Error(`${filePath} shrank while being read`)
        filled += bytesRead
      }
      let end = buf.length
      // A negative offset would count from the end of the buffer, hence the guard.
      for (let nl = buf.lastIndexOf(NEWLINE); nl >= 0; nl = end > 0 ? buf.lastIndexOf(NEWLINE, end - 1) : -1) {
        const line = join(buf.subarray(nl + 1, end))
        end = nl
        if (line.trim()) yield line
      }
      partial.push(buf.subarray(0, end))
    }
    const first = join(Buffer.alloc(0))
    if (first.trim()) yield first
  } finally {
    await handle.close()
  }
}

/**
 * The non-empty lines within bytes [`start`, `end`) of an open file, in order,
 * each with the offset it begins at. A last line without its newline is yielded
 * too. Reads in chunks, so the event loop runs between them.
 */
export async function* readLines(
  handle: fs.promises.FileHandle,
  start: number,
  end: number
): AsyncGenerator<{ line: string; offset: number }> {
  // Pieces of the line whose newline is not read yet, and where it begins.
  let partial: Buffer[] = []
  let offset = start
  const take = (tail: Buffer): string => {
    const line = partial.length ? Buffer.concat([...partial, tail]) : tail
    partial = []
    return line.toString('utf-8')
  }
  for (let pos = start; pos < end; ) {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK, end - pos))
    const { bytesRead } = await handle.read(buf, 0, buf.length, pos)
    if (!bytesRead) throw new Error('file shrank while being read')
    const chunk = buf.subarray(0, bytesRead)
    let from = 0
    for (let nl = chunk.indexOf(NEWLINE); nl >= 0; nl = chunk.indexOf(NEWLINE, from)) {
      const line = take(chunk.subarray(from, nl))
      if (line.trim()) yield { line, offset }
      from = nl + 1
      offset = pos + from
    }
    partial.push(chunk.subarray(from))
    pos += bytesRead
  }
  const last = take(Buffer.alloc(0))
  if (last.trim()) yield { line: last, offset }
}

/** The normalized messages of a JSONL file, newest first. See `readLinesFromEnd`. */
export async function* readMessagesFromEnd(filePath: string, normalize: Normalizer): AsyncGenerator<any> {
  for await (const line of readLinesFromEnd(filePath)) {
    let msg: any
    try {
      msg = normalize(JSON.parse(line))
    } catch {
      continue /* skip malformed lines */
    }
    if (msg) yield msg
  }
}

/** The last `limit` messages of a JSONL file, oldest first. */
export async function readRecentMessages(
  filePath: string,
  limit: number,
  normalize: Normalizer
): Promise<{ messages: any[]; hasMore: boolean }> {
  const newestFirst: any[] = []
  let hasMore = false
  for await (const msg of readMessagesFromEnd(filePath, normalize)) {
    if (newestFirst.length >= limit) {
      hasMore = true
      break
    }
    newestFirst.push(msg)
  }
  return { messages: newestFirst.reverse(), hasMore }
}
