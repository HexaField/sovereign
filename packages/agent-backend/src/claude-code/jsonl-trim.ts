// Compact-boundary JSONL trimmer — prevents unbounded JSONL growth.
//
// Background: the Claude Code SDK appends every message to a per-session
// JSONL. When auto-compaction fires, it adds a `compact_boundary` system
// entry followed by a compacted summary user message; the old content stays
// in the file. cozempic's tool_result stripper handles early growth, but
// after 30–50 compactions the pre-boundary content — all stripped of tool
// results — can reach 50 MB while delivering zero additional context (the
// compacted summary already replaced it all).
//
// `trimJsonlToLastCompaction` reduces such a file by 95–97% while keeping
// the agent's full context intact: the compact_boundary + anchor entry +
// post-boundary content is everything the SDK needs to resume correctly.

import fs from 'node:fs'

/**
 * Truncate a JSONL to just the last `compact_boundary` entry, one anchor
 * entry, and everything that follows.
 *
 * The anchor entry is the message whose UUID equals the compact_boundary's
 * `logicalParentUuid` — the SDK resolves its UUID chain against it. Without
 * it, the compact_boundary has a dangling `logicalParentUuid`, which the SDK
 * may warn about. Everything else before the boundary delivers no additional
 * context: the compacted summary (first user message after the boundary)
 * already contains the full conversation history.
 *
 * Write path is atomic (write to `.trim-tmp`, then `rename`), so a crash
 * never leaves a half-written JSONL.
 *
 * Returns the number of bytes reclaimed (0 when no compact_boundary exists
 * or when the trimmed file would not be meaningfully smaller than the
 * original).
 */
export function trimJsonlToLastCompaction(filePath: string): number {
  const raw = fs.readFileSync(filePath, 'utf-8')
  const lines = raw.split('\n')
  const originalSize = raw.length

  // Find the last compact_boundary entry (scan from the end for speed).
  let lastCbIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue
    try {
      const e = JSON.parse(lines[i]) as Record<string, unknown>
      if (e.type === 'system' && e.subtype === 'compact_boundary') {
        lastCbIdx = i
        break
      }
    } catch {
      /* skip invalid JSON */
    }
  }
  if (lastCbIdx < 0) return 0

  // Locate the anchor entry — the single pre-boundary message the SDK needs
  // for `logicalParentUuid` resolution.
  const cb = JSON.parse(lines[lastCbIdx]) as Record<string, unknown>
  const anchorUuid = typeof cb.logicalParentUuid === 'string' ? cb.logicalParentUuid : undefined

  let anchorIdx = -1
  if (anchorUuid) {
    for (let i = lastCbIdx - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue
      try {
        const e = JSON.parse(lines[i]) as Record<string, unknown>
        if (e.uuid === anchorUuid) {
          anchorIdx = i
          break
        }
      } catch {
        /* skip */
      }
    }
  }

  // Assemble: [anchor?] [compact_boundary … end]
  const kept: string[] = []
  if (anchorIdx >= 0) kept.push(lines[anchorIdx])
  for (let i = lastCbIdx; i < lines.length; i++) kept.push(lines[i])
  const newContent = kept.join('\n')
  if (newContent.length >= originalSize) return 0

  // Atomic write.
  const tmp = filePath + '.trim-tmp'
  fs.writeFileSync(tmp, newContent, 'utf-8')
  fs.renameSync(tmp, filePath)
  return originalSize - newContent.length
}

/** What an older copy of an instructions file keeps in place of its text. */
const SUPERSEDED = '[superseded by a later copy of this file further down]'

/**
 * Claude Code injects each instructions file (~/.claude/CLAUDE.md, a
 * project CLAUDE.md) as an `instructions` attachment at every session start
 * where the file changed, and keeps the old copies: a long thread carried
 * five copies of a ~24k-token CLAUDE.md. Replace the text of every copy but
 * the newest of each file with a short marker. Entries and their uuid links
 * stay, so the SDK resumes the transcript as before.
 *
 * Atomic write. Returns the characters removed (0 when nothing changed).
 */
export function stubSupersededInstructions(filePath: string): number {
  const lines = fs.readFileSync(filePath, 'utf-8').split('\n')
  const parsed = lines.map((line) => {
    if (!line.includes('"instructions"')) return undefined
    try {
      const e = JSON.parse(line) as {
        type?: string
        attachment?: { type?: string; files?: Array<{ path?: string; content?: unknown }> }
      }
      return e.type === 'attachment' && e.attachment?.type === 'instructions' && Array.isArray(e.attachment.files)
        ? e
        : undefined
    } catch {
      return undefined
    }
  })
  // The newest line holding each file.
  const newest = new Map<string, number>()
  parsed.forEach((e, i) => e?.attachment!.files!.forEach((f) => f.path && newest.set(f.path, i)))

  let freed = 0
  parsed.forEach((e, i) => {
    if (!e) return
    let changed = false
    for (const f of e.attachment!.files!) {
      if (!f.path || newest.get(f.path) === i || typeof f.content !== 'string' || f.content === SUPERSEDED) continue
      freed += f.content.length - SUPERSEDED.length
      f.content = SUPERSEDED
      changed = true
    }
    if (changed) lines[i] = JSON.stringify(e)
  })
  if (freed <= 0) return 0

  const tmp = filePath + '.instr-tmp'
  fs.writeFileSync(tmp, lines.join('\n'), 'utf-8')
  fs.renameSync(tmp, filePath)
  return freed
}

/** Tools whose inputs carry bulk text (file contents, subagent briefs, prompts). */
const BULKY_INPUT_TOOLS = new Set([
  'Bash',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'mcp__code__edit',
  'mcp__code__edit_files',
  'mcp__sovereign__agents_spawn',
  'mcp__sovereign__cron_create',
  'mcp__sovereign__sessions_send'
])
/** An old input string longer than this keeps only its first `KEEP_CHARS`. */
const LONG_STRING = 600
const KEEP_CHARS = 300

type Block = { type?: string; name?: string; input?: unknown; content?: unknown }

/**
 * cozempic stubs old tool results but leaves the image blocks inside them
 * (its image-strip only sees top-level images), and never touches old
 * tool_use inputs. A long thread carried 2.1 M characters of base64 from old
 * screenshot `Read`s, plus whole files written by Write/Edit and subagent
 * briefs long since acted on. For entries more than `oldAfterTurns` turns old:
 * replace each image inside a tool_result with a text marker, cut every long
 * text block in a tool_result's content list (cozempic stubs only string
 * content), and cut every long string in a bulky tool's input to its head,
 * keeping the input's keys.
 * A turn is a user prompt, not a tool_result message (as cozempic counts
 * them). Entries, ids and uuid links stay, so the SDK resumes as before.
 *
 * Atomic write. Returns the characters cut from tool inputs and the number of
 * images stubbed (an image costs tokens by its pixels, not its base64 length).
 */
export function stubAgedBulk(
  filePath: string,
  { oldAfterTurns = 40 }: { oldAfterTurns?: number } = {}
): { chars: number; images: number } {
  const lines = fs.readFileSync(filePath, 'utf-8').split('\n')
  const parsed = lines.map((line) => {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return undefined
    try {
      const e = JSON.parse(line) as { type?: string; message?: { content?: unknown } }
      return e.type === 'user' || e.type === 'assistant' ? e : undefined
    } catch {
      return undefined
    }
  })
  const isPrompt = (e: (typeof parsed)[number]) => {
    if (e?.type !== 'user') return false
    const c = e.message?.content
    return typeof c === 'string' || (Array.isArray(c) && !c.some((b: Block) => b?.type === 'tool_result'))
  }
  const total = parsed.filter(isPrompt).length

  const imageStub = { type: 'text', text: `[image omitted: older than ${oldAfterTurns} turns]` }
  const cutMark = `… [trimmed: older than ${oldAfterTurns} turns]`
  let chars = 0
  let images = 0
  const cut = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (v.length <= LONG_STRING) return v
      const s = v.slice(0, KEEP_CHARS) + cutMark
      chars += v.length - s.length
      return s
    }
    if (Array.isArray(v)) return v.map(cut)
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)]))
    return v
  }

  let turn = 0
  parsed.forEach((e, i) => {
    if (isPrompt(e)) turn++
    const blocks = e?.message?.content
    if (total - turn < oldAfterTurns || !Array.isArray(blocks)) return
    const before = chars + images
    for (const b of blocks as Block[]) {
      if (b?.type === 'tool_result' && Array.isArray(b.content)) {
        b.content = b.content.map((x: Block & { text?: unknown }) =>
          x?.type === 'image' ? (images++, imageStub) : x?.type === 'text' ? { ...x, text: cut(x.text) } : x
        )
      } else if (b?.type === 'tool_use' && b.name && BULKY_INPUT_TOOLS.has(b.name)) {
        b.input = cut(b.input)
      }
    }
    if (chars + images !== before) lines[i] = JSON.stringify(e)
  })
  if (chars + images === 0) return { chars, images }

  const tmp = filePath + '.bulk-tmp'
  fs.writeFileSync(tmp, lines.join('\n'), 'utf-8')
  fs.renameSync(tmp, filePath)
  return { chars, images }
}
