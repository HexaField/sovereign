// Copies a Claude Code transcript's turns into the shared history log after each
// result. A transcript passes 150 MB, so a sync reads only what it gained: it
// remembers, per session, where to parse from next. The log it leaves is the one
// a parse of the whole transcript would give.

import fs from 'node:fs'
import { isFoldableTurn, type ParsedTurn } from '@sovereign/core'
import { readLines } from '@sovereign/primitives'
import { historyLogExists, mergeIntoHistoryLog } from '../history-log.js'
import { DUPLICATE_PROMPT_MS, normalizeClaudeCodeEntry, parseClaudeCodeTurns, startsRound } from './history.js'

/** Bytes before the last sync's end that an appended-to file still has there. */
const TAIL_BYTES = 256

interface Cursor {
  file: string
  ino: number
  size: number
  mtimeMs: number
  tail: Buffer
  /** Where the next sync parses from: the start of a round. */
  offset: number
  /** Whether a reply lies before `offset`. */
  replied: boolean
  /** Whether the log exists because of this transcript. */
  logged: boolean
}

async function readTail(handle: fs.promises.FileHandle, end: number): Promise<Buffer> {
  const buf = Buffer.alloc(Math.min(TAIL_BYTES, end))
  await handle.read(buf, 0, buf.length, end - buf.length)
  return buf
}

/**
 * Parse bytes [`from`, `size`) one stretch of rounds at a time. A cut falls only
 * before a round that starts after the parser's duplicate-prompt window, so no
 * turn depends on the other side of it.
 */
async function parseFrom(
  handle: fs.promises.FileHandle,
  from: number,
  size: number,
  replied: boolean,
  call: boolean
): Promise<{ turns: ParsedTurn[]; offset: number; replied: boolean }> {
  const turns: ParsedTurn[] = []
  let offset = from
  let messages: any[] = []
  let roundAt = -Infinity
  const parse = () => {
    const parsed = parseClaudeCodeTurns(messages, call)
    // A whole-file parse folds these into the earlier reply.
    return replied ? parsed.filter((t) => !isFoldableTurn(t)) : parsed
  }
  for await (const { line, offset: lineAt } of readLines(handle, from, size)) {
    let message: any
    try {
      message = normalizeClaudeCodeEntry(JSON.parse(line))
    } catch {
      continue /* malformed or half-written line */
    }
    if (!message) continue
    if (startsRound(message)) {
      if (message.timestamp - roundAt > DUPLICATE_PROMPT_MS) {
        const done = parse()
        // Before the first reply, system events still wait for one to fold into.
        if (replied || done.some((t) => t.role === 'assistant')) {
          for (const turn of done) turns.push(turn)
          messages = []
          offset = lineAt
          replied = true
        }
      }
      roundAt = message.timestamp
    }
    messages.push(message)
  }
  for (const turn of parse()) turns.push(turn)
  return { turns, offset, replied }
}

/**
 * A sync function holding one cursor per session. It reads the whole transcript
 * the first time, and again when the file is no longer the one it read, grown:
 * another path or inode, shorter, or with other bytes where it ended.
 */
export function createHistorySync(
  dataDir: string,
  isCall: (sessionKey: string) => boolean = () => false
): (sessionKey: string, file: string) => Promise<void> {
  const cursors = new Map<string, Cursor>()
  const queues = new Map<string, Promise<void>>()

  async function sync(sessionKey: string, file: string): Promise<void> {
    const stat = await fs.promises.stat(file).catch(() => null)
    if (!stat) return
    let cursor = cursors.get(sessionKey)
    if (cursor && (cursor.file !== file || cursor.ino !== stat.ino || stat.size < cursor.size)) cursor = undefined
    if (cursor?.logged && !historyLogExists(dataDir, sessionKey)) cursor = undefined
    if (cursor && stat.size === cursor.size && stat.mtimeMs === cursor.mtimeMs) return

    const handle = await fs.promises.open(file, 'r')
    try {
      // Same size with a new mtime is a rewrite, not an append.
      if (cursor && (stat.size === cursor.size || !cursor.tail.equals(await readTail(handle, cursor.size)))) {
        cursor = undefined
      }
      const { turns, offset, replied } = await parseFrom(
        handle,
        cursor?.offset ?? 0,
        stat.size,
        cursor?.replied ?? false,
        isCall(sessionKey)
      )
      const entries = turns.map(({ role, content, timestamp }) => ({ role, content, timestamp }))
      // A failed write keeps the old cursor, so the next sync reads these again.
      if (!mergeIntoHistoryLog(dataDir, sessionKey, entries)) return
      cursors.set(sessionKey, {
        file,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        tail: await readTail(handle, stat.size),
        offset,
        replied,
        logged: entries.length > 0 || (cursor?.logged ?? false)
      })
    } finally {
      await handle.close()
    }
  }

  return (sessionKey, file) => {
    const next = (queues.get(sessionKey) ?? Promise.resolve())
      .then(() => sync(sessionKey, file))
      .catch((err) => console.warn('[history-log] CC sync error:', err))
    queues.set(sessionKey, next)
    return next
  }
}
