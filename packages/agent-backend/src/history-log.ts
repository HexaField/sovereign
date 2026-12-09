// Sovereign-owned append-only history log.
//
// Every message that passes through any agent backend gets appended here
// as a JSONL entry. This log is NEVER compacted, truncated, or modified
// after writing — it is the permanent source of truth for UI history
// display. Compaction only affects the LLM context (state.messages),
// not this log.
//
// Layout:
//   <dataDir>/agent-backend/history/<sessionKey>.jsonl
//
// Each line is a JSON-serialised ChatMessage (the same shape local-llm
// uses internally: OpenAI wire format + timestamp). This lets getHistory
// read directly from the log via the existing toGenericMessages →
// parseTurns pipeline without any format translation.

import fs from 'node:fs'
import path from 'node:path'

const HISTORY_SUBDIR = path.join('agent-backend', 'history')

/** Resolve the JSONL path for a session's history log. */
export function historyLogPath(dataDir: string, sessionKey: string): string {
  return path.join(dataDir, HISTORY_SUBDIR, `${encodeURIComponent(sessionKey)}.jsonl`)
}

/** Append a single message to the session's history log.
 *  Creates the directory and file on first call. Writes are synchronous
 *  (append to EOF) — safe for sequential message arrival within a turn.
 *  Partial writes from crashes are handled by the reader (malformed
 *  lines get skipped). */
export function appendToHistoryLog(dataDir: string, sessionKey: string, message: unknown): void {
  const filePath = historyLogPath(dataDir, sessionKey)
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.appendFileSync(filePath, JSON.stringify(message) + '\n')
  } catch (err) {
    console.warn(`[history-log] append failed for ${sessionKey}:`, err)
  }
}

/** Append multiple messages to the session's history log in one write.
 *  Returns false when the write failed. */
export function appendBatchToHistoryLog(dataDir: string, sessionKey: string, messages: unknown[]): boolean {
  if (messages.length === 0) return true
  const filePath = historyLogPath(dataDir, sessionKey)
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const lines = messages.map((m) => JSON.stringify(m)).join('\n') + '\n'
    fs.appendFileSync(filePath, lines)
    return true
  } catch (err) {
    console.warn(`[history-log] batch append failed for ${sessionKey}:`, err)
    return false
  }
}

/** Read all messages from the session's history log.
 *  Returns an array of raw message objects (same shape as ChatMessage).
 *  Skips malformed lines gracefully. Returns empty array when the log
 *  doesn't exist. Claude Code skill-load turns are filtered out on read
 *  (see `isSkillLoadEntry`) — the file keeps them. */
export function readHistoryLog(dataDir: string, sessionKey: string): any[] {
  const filePath = historyLogPath(dataDir, sessionKey)
  try {
    const content = fs.readFileSync(filePath, 'utf-8')
    const messages: any[] = []
    for (const line of content.split('\n')) {
      if (!line.trim()) continue
      try {
        const message = JSON.parse(line)
        // Skill loads written before the JSONL filter existed stay in old
        // logs; hide them on read (the file itself is never rewritten).
        if (!isSkillLoadEntry(message)) messages.push(message)
      } catch {
        /* skip malformed line — partial write from crash */
      }
    }
    return messages
  } catch {
    return [] // file doesn't exist yet
  }
}

/** Check whether a history log exists for a session. */
export function historyLogExists(dataDir: string, sessionKey: string): boolean {
  return fs.existsSync(historyLogPath(dataDir, sessionKey))
}

/** A Claude Code skill load reaches the log as a user turn whose text opens
 *  with this line: the JSONL entry is `isMeta` + `sourceToolUseID`, but log
 *  entries keep only role/content/timestamp, so the text is the marker.
 *  It is tool output, never a user turn. */
const SKILL_LOAD_PREFIX = 'Base directory for this skill: '

function isSkillLoadEntry(message: any): boolean {
  if (message?.role !== 'user') return false
  const content = message.content
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((b: any) => b?.type === 'text')
            .map((b: any) => b.text ?? '')
            .join('\n')
        : ''
  return text.trimStart().startsWith(SKILL_LOAD_PREFIX)
}

/** Seed the history log from an existing messages array.
 *  Used during migration: takes the current state.messages and writes
 *  them all to the log as a baseline. Only writes if the log doesn't
 *  already exist (won't overwrite or duplicate). */
export function seedHistoryLog(dataDir: string, sessionKey: string, messages: unknown[]): void {
  if (historyLogExists(dataDir, sessionKey)) return
  appendBatchToHistoryLog(dataDir, sessionKey, messages)
}

/** The timestamps a log holds, and the file state they were read from. */
export const loggedTimestamps = new Map<string, { version: string; seen: Set<number> }>()

function fileVersion(filePath: string): string {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false })
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : ''
}

function addTimestamps(seen: Set<number>, messages: unknown[]): void {
  for (const m of messages) {
    const ts = (m as any)?.timestamp
    if (typeof ts === 'number') seen.add(ts)
  }
}

/** Merge messages into an existing history log, deduplicating by timestamp.
 *  Used during backend switches: the outgoing backend's full history gets
 *  merged into the log so turns from both eras are preserved. When the log
 *  doesn't exist yet, all messages are written (equivalent to seedHistoryLog).
 *  When it does exist, only messages with timestamps not already in the log
 *  get appended. Claude Code merges after every turn, so the log is read again
 *  only when something else changed it. Returns false when the write failed. */
export function mergeIntoHistoryLog(dataDir: string, sessionKey: string, messages: unknown[]): boolean {
  if (messages.length === 0) return true
  const filePath = historyLogPath(dataDir, sessionKey)
  const version = fileVersion(filePath)
  let logged = loggedTimestamps.get(filePath)
  if (logged?.version !== version) {
    logged = { version, seen: new Set() }
    addTimestamps(logged.seen, readHistoryLog(dataDir, sessionKey))
    loggedTimestamps.set(filePath, logged)
  }
  const { seen } = logged
  const fresh = messages.filter((m) => {
    const ts = (m as any)?.timestamp
    return typeof ts !== 'number' || !seen.has(ts)
  })
  if (fresh.length === 0) return true
  if (!appendBatchToHistoryLog(dataDir, sessionKey, fresh)) return false
  addTimestamps(seen, fresh)
  logged.version = fileVersion(filePath)
  return true
}
