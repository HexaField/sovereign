// History Archive — append-only preservation of conversation history that a
// backend changes.
//
// Archive layout:
//   <dataDir>/agent-backend/history-archive/
//     <backendSessionId>/
//       raw-tool-output.jsonl   — filter-trimmed tool outputs (append-only)
//       pre-recycle/
//         <timestamp>.jsonl     — full JSONL snapshots, written by the retired
//                                 session recycle and PreCompact hook. Nothing
//                                 writes them now; they stay, and stay readable.
//       pre-strategy/
//         <timestamp>.json      — full message array before strategy pruning (local-llm)

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const ARCHIVE_SUBDIR = 'history-archive'

/** Resolve the archive directory for a session, creating it if needed. */
function archiveDir(dataDir: string, sessionId: string, ...sub: string[]): string {
  const dir = path.join(dataDir, 'agent-backend', ARCHIVE_SUBDIR, sessionId, ...sub)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ── Claude Code: raw tool output before filter trims it ───────────────

/**
 * Append a raw tool output entry to the session's archive log.
 * Called by the context filter when it trims a tool result — the raw
 * (unfiltered) output gets preserved here before the trimmed version
 * enters the conversation.
 *
 * Format: one JSON object per line (JSONL), append-only.
 */
export function archiveRawToolOutput(
  dataDir: string,
  sessionId: string,
  entry: {
    ts: number
    toolName: string
    toolUseId: string
    rawChars: number
    trimmedChars: number
    raw: unknown
  }
): void {
  const dir = archiveDir(dataDir, sessionId)
  const file = path.join(dir, 'raw-tool-output.jsonl')
  try {
    fs.appendFileSync(file, JSON.stringify(entry) + '\n')
  } catch (err) {
    console.warn('[history-archive] failed to archive raw tool output:', err)
  }
}

// ── Local-LLM: message array snapshot before strategy pruning ─────────

/**
 * Write the full message array to the archive before context strategies
 * mutate it. Each strategy run creates a timestamped snapshot.
 *
 * @returns The archive file path, or null on failure.
 */
// ── Read archived history back for UI display ────────────────────────

export interface ArchiveSnapshot {
  /** Archive file path. */
  path: string
  /** Timestamp the snapshot was taken (extracted from filename). */
  timestamp: number
  /** File size in bytes. */
  size: number
}

/**
 * List the pre-recycle JSONL snapshots of a session, newest first. Returns
 * an empty array when there are none. Reads only the directory and the file
 * sizes, never the files.
 */
export async function listSessionArchives(dataDir: string, sessionId: string): Promise<ArchiveSnapshot[]> {
  const dir = path.join(dataDir, 'agent-backend', ARCHIVE_SUBDIR, sessionId, 'pre-recycle')
  let files: string[]
  try {
    files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl'))
  } catch {
    return []
  }
  const snapshots: ArchiveSnapshot[] = []
  for (const f of files) {
    const fullPath = path.join(dir, f)
    try {
      const stat = await fsp.stat(fullPath)
      const ts = parseInt(f.replace('.jsonl', ''), 10)
      snapshots.push({ path: fullPath, timestamp: isNaN(ts) ? 0 : ts, size: stat.size })
    } catch {
      /* removed while listing */
    }
  }
  return snapshots.sort((a, b) => b.timestamp - a.timestamp)
}

/**
 * Read an archived JSONL file line by line (a stream, not one string) and
 * return its JSON-parsed entries. Malformed lines are skipped; a missing
 * file gives an empty array. The caller applies the same normalizer +
 * parser it uses for the live JSONL.
 */
export async function readArchiveEntries(archivePath: string): Promise<unknown[]> {
  const entries: unknown[] = []
  let handle: fsp.FileHandle
  try {
    handle = await fsp.open(archivePath, 'r')
  } catch {
    return entries
  }
  try {
    for await (const line of handle.readLines({ encoding: 'utf-8' })) {
      if (!line.trim()) continue
      try {
        entries.push(JSON.parse(line))
      } catch {
        /* skip malformed */
      }
    }
  } catch (err) {
    console.warn(`[history-archive] failed to read ${archivePath}:`, err)
  } finally {
    await handle.close().catch(() => {})
  }
  return entries
}

/**
 * One page of archived turns: the newest `limit` turns older than `before`,
 * oldest first. Reads snapshots newest-first and stops once it holds more
 * than `limit` turns, so a page reads a few snapshots, not all of them.
 *
 * Why that is enough: a snapshot copied the live JSONL as it was at its
 * timestamp. A line written before time T that a later snapshot still holds
 * was in the file at T as well. So every turn older than `before` that any
 * snapshot holds is in the oldest snapshot taken at or after `before`, or in
 * an older one; reading starts there. Older snapshots add only older turns
 * (recycles cut lines from the front). A turn found in several snapshots
 * keeps its copy from the oldest one read: the later copies are the pruned
 * ones. Turns without a timestamp cannot be placed on a page and are left out.
 */
export async function pageArchivedTurns<T extends { timestamp: number }>(
  snapshots: readonly ArchiveSnapshot[],
  opts: { before: number; limit: number; parse: (entries: unknown[]) => T[] }
): Promise<{ turns: T[]; hasMore: boolean; snapshotsRead: number }> {
  const { before, limit, parse } = opts
  const newestFirst = [...snapshots].sort((a, b) => b.timestamp - a.timestamp)
  let start = 0
  for (let i = 0; i < newestFirst.length; i++) {
    if (newestFirst[i].timestamp >= before) start = i
    else break
  }
  const byTs = new Map<number, T>()
  let snapshotsRead = 0
  for (let i = start; i < newestFirst.length; i++) {
    const entries = await readArchiveEntries(newestFirst[i].path)
    snapshotsRead++
    for (const turn of parse(entries)) {
      if (!turn.timestamp || !(turn.timestamp < before)) continue
      byTs.set(turn.timestamp, turn)
    }
    if (byTs.size > limit) break
  }
  const all = [...byTs.values()].sort((a, b) => a.timestamp - b.timestamp)
  return { turns: all.length > limit ? all.slice(-limit) : all, hasMore: all.length > limit, snapshotsRead }
}

/**
 * List all pre-strategy JSON snapshots for a session, sorted oldest-first.
 * These are written by local-llm before context strategies / compaction
 * modify the messages array. Format: JSON array of ChatMessage objects.
 */
export function listStrategyArchives(dataDir: string, sessionId: string): ArchiveSnapshot[] {
  const dir = path.join(dataDir, 'agent-backend', ARCHIVE_SUBDIR, sessionId, 'pre-strategy')
  try {
    if (!fs.existsSync(dir)) return []
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
    return files
      .map((f) => {
        const ts = parseInt(f.replace('.json', ''), 10)
        const fullPath = path.join(dir, f)
        const stat = fs.statSync(fullPath)
        return { path: fullPath, timestamp: isNaN(ts) ? 0 : ts, size: stat.size }
      })
      .sort((a, b) => a.timestamp - b.timestamp) // oldest first
  } catch {
    return []
  }
}

/**
 * Read a pre-strategy archive file. Returns the raw ChatMessage array.
 * Unlike readArchiveEntries (JSONL), these files contain a single JSON array.
 */
export function readStrategyArchive(archivePath: string): any[] {
  try {
    const content = fs.readFileSync(archivePath, 'utf-8')
    const parsed = JSON.parse(content)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function archiveMessagesBeforeStrategies(
  dataDir: string,
  sessionKey: string,
  messages: readonly unknown[]
): string | null {
  const dir = archiveDir(dataDir, sessionKey, 'pre-strategy')
  const dest = path.join(dir, `${Date.now()}.json`)
  try {
    fs.writeFileSync(dest, JSON.stringify(messages), 'utf-8')
    return dest
  } catch (err) {
    console.warn('[history-archive] failed to archive messages before strategies:', err)
    return null
  }
}
