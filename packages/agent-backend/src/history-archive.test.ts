import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {
  archiveRawToolOutput,
  archiveMessagesBeforeStrategies,
  listSessionArchives,
  pageArchivedTurns,
  readArchiveEntries
} from './history-archive.js'

describe('History Archive', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-archive-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  describe('pre-recycle snapshot reader', () => {
    /** Write snapshot `<ts>.jsonl` holding one `{ ts, text }` line per entry. */
    function snapshot(sessionId: string, ts: number, lines: { ts: number; text: string }[]): void {
      const dir = path.join(tmpDir, 'agent-backend', 'history-archive', sessionId, 'pre-recycle')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${ts}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    }
    const parse = (entries: unknown[]) =>
      (entries as { ts: number; text: string }[]).map((e) => ({ timestamp: e.ts, text: e.text }))
    const turns = (from: number, to: number, text = 't') =>
      Array.from({ length: to - from + 1 }, (_, i) => ({ ts: from + i, text: `${text}${from + i}` }))

    it('lists snapshots newest first, and none for a session without archives', async () => {
      snapshot('s1', 100, turns(1, 2))
      snapshot('s1', 300, turns(1, 3))
      snapshot('s1', 200, turns(1, 2))
      expect((await listSessionArchives(tmpDir, 's1')).map((s) => s.timestamp)).toEqual([300, 200, 100])
      expect(await listSessionArchives(tmpDir, 'none')).toEqual([])
    })

    it('reads entries line by line, skipping blank and malformed lines; a missing file reads empty', async () => {
      const file = path.join(tmpDir, 'a.jsonl')
      fs.writeFileSync(file, '{"a":1}\n\nnot json\n{"a":2}')
      expect(await readArchiveEntries(file)).toEqual([{ a: 1 }, { a: 2 }])
      expect(await readArchiveEntries(path.join(tmpDir, 'missing.jsonl'))).toEqual([])
    })

    it('pages newest first and stops reading once the page is full', async () => {
      // A snapshot is named by the time it was taken, so after its last line. Each
      // recycle cut the lines before its boundary, so each snapshot holds a window.
      snapshot('s2', 10, turns(1, 10))
      snapshot('s2', 20, turns(8, 20))
      snapshot('s2', 30, turns(18, 30))
      const snaps = await listSessionArchives(tmpDir, 's2')

      const first = await pageArchivedTurns(snaps, { before: Infinity, limit: 5, parse })
      expect(first.turns.map((t) => t.timestamp)).toEqual([26, 27, 28, 29, 30])
      expect(first.hasMore).toBe(true)
      expect(first.snapshotsRead).toBe(1)

      const next = await pageArchivedTurns(snaps, { before: 18, limit: 5, parse })
      expect(next.turns.map((t) => t.timestamp)).toEqual([13, 14, 15, 16, 17])
      expect(next.hasMore).toBe(true)
      // The newest snapshot (taken after 18) is skipped: an older one taken after 18 holds the same lines.
      expect(next.snapshotsRead).toBe(1)

      const last = await pageArchivedTurns(snaps, { before: 4, limit: 5, parse })
      expect(last.turns.map((t) => t.timestamp)).toEqual([1, 2, 3])
      expect(last.hasMore).toBe(false)
    })

    it('keeps the copy from the oldest snapshot read when snapshots overlap', async () => {
      snapshot('s3', 4, turns(1, 4, 'full'))
      snapshot('s3', 6, turns(3, 6, 'pruned'))
      const page = await pageArchivedTurns(await listSessionArchives(tmpDir, 's3'), { before: 7, limit: 10, parse })
      expect(page.turns.map((t) => t.text)).toEqual(['full1', 'full2', 'full3', 'full4', 'pruned5', 'pruned6'])
      expect(page.hasMore).toBe(false)
    })
  })

  describe('archiveRawToolOutput', () => {
    it('appends entries to the raw-tool-output JSONL', () => {
      const sessionId = 'test-session-3'

      archiveRawToolOutput(tmpDir, sessionId, {
        ts: 1000,
        toolName: 'Bash',
        toolUseId: 'toolu_001',
        rawChars: 50000,
        trimmedChars: 40000,
        raw: { stdout: 'very long output...', stderr: '' }
      })

      archiveRawToolOutput(tmpDir, sessionId, {
        ts: 2000,
        toolName: 'Read',
        toolUseId: 'toolu_002',
        rawChars: 20000,
        trimmedChars: 12000,
        raw: 'large file content...'
      })

      const archiveFile = path.join(tmpDir, 'agent-backend', 'history-archive', sessionId, 'raw-tool-output.jsonl')
      expect(fs.existsSync(archiveFile)).toBe(true)

      const lines = fs.readFileSync(archiveFile, 'utf-8').trim().split('\n')
      expect(lines).toHaveLength(2)

      const entry1 = JSON.parse(lines[0])
      expect(entry1.toolName).toBe('Bash')
      expect(entry1.rawChars).toBe(50000)

      const entry2 = JSON.parse(lines[1])
      expect(entry2.toolName).toBe('Read')
    })
  })

  describe('archiveMessagesBeforeStrategies', () => {
    it('writes the full message array to a timestamped file', () => {
      const sessionKey = 'test-session-4'
      const messages = [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi there' },
        { role: 'tool', content: 'some large tool output that will get pruned' }
      ]

      const archivePath = archiveMessagesBeforeStrategies(tmpDir, sessionKey, messages)

      expect(archivePath).not.toBeNull()
      expect(fs.existsSync(archivePath!)).toBe(true)

      const archived = JSON.parse(fs.readFileSync(archivePath!, 'utf-8'))
      expect(archived).toHaveLength(3)
      expect(archived[2].content).toBe('some large tool output that will get pruned')
    })

    it('preserves messages even after the source array gets mutated', () => {
      const sessionKey = 'test-session-5'
      const messages = [
        { role: 'user', content: 'hello' },
        { role: 'tool', content: 'original content' }
      ]

      const archivePath = archiveMessagesBeforeStrategies(tmpDir, sessionKey, messages)

      // Simulate strategy mutation
      messages[1].content = '[pruned]'
      messages.splice(0, 1) // remove first message

      // Archive still has the original
      const archived = JSON.parse(fs.readFileSync(archivePath!, 'utf-8'))
      expect(archived).toHaveLength(2)
      expect(archived[0].content).toBe('hello')
      expect(archived[1].content).toBe('original content')
    })
  })
})
