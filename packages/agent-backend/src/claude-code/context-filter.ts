// Context Filter — Layer 1 of context management.
//
// Intercepts tool results via the PostToolUse hook and trims/deduplicates
// content before it enters the model's context window. Operates entirely
// in real time — no batch processing, no JSONL rewriting.

import { createHash } from 'node:crypto'

export interface ContextFilterConfig {
  enabled: boolean
  /** Tool results above this byte count get trimmed. File reads and dumps keep their head up to it; other output keeps head + tail. */
  trimThresholdBytes: number
  /** Maximum lines kept when head + tail trimming (half head, half tail). */
  trimMaxLines: number
  /** Search results (Grep, grep, rg) keep their head up to this byte count. */
  searchTrimBytes: number
  /** Content blocks at or above this size participate in dedup. */
  dedupMinBytes: number
  /** Strip model signature blocks from tool outputs. */
  stripSignatures: boolean
}

export const CONTEXT_FILTER_DEFAULTS: ContextFilterConfig = {
  enabled: true,
  trimThresholdBytes: 8192,
  trimMaxLines: 40,
  searchTrimBytes: 4096,
  dedupMinBytes: 1024,
  stripSignatures: true
}

/** A Bash command whose output is a search (grep, rg, git grep anywhere in it). */
const SEARCH_COMMAND = /(?:^|[;&|(]\s*)(?:grep|egrep|rg|git\s+grep)\s/
/** A Bash command whose output is a file's text (sed -n, cat, head, nl). */
const FILE_COMMAND = /(?:^|[;&|(]\s*)(?:sed\s+-n|cat|head|nl)\s/

/** How a tool result is cut when over its limit. */
export type OutputKind = 'file' | 'search' | 'other' | 'whole'

/** Tools that bound their own output to what the call asked for: never trimmed, only deduplicated.
 *  A cut codegraph_explore result loses the source it was called for. */
const WHOLE_OUTPUT_TOOL = /^mcp__codegraph__/

/** The output kind of a Bash command. */
export function bashOutputKind(command: string): OutputKind {
  if (SEARCH_COMMAND.test(command)) return 'search'
  if (FILE_COMMAND.test(command)) return 'file'
  return 'other'
}

/** Signature patterns — model-generated footer blocks echoed via tool results. */
const SIGNATURE_PATTERNS = [
  /\n---\n\*?(?:Generated|Created|Co-Authored)[^\n]*$/s,
  /\n🤖 Generated with \[Claude Code\]\([^)]*\)\s*$/s,
  /\nCo-Authored-By: Claude[^\n]*$/s
]

export function createContextFilter(initialConfig?: Partial<ContextFilterConfig>) {
  const cfg: ContextFilterConfig = { ...CONTEXT_FILTER_DEFAULTS, ...initialConfig }
  /** MD5 → first-seen turn index. Blocks seen before get stubbed. */
  const seenHashes = new Map<string, number>()
  let turnCounter = 0

  // Telemetry counters — accumulate for the lifetime of the session (NOT
  // cleared by `reset()`, which only clears dedup state on recycle). Exposed
  // via `stats()` for observability into how much the filter is reclaiming.
  let trimCount = 0
  let trimBytesReclaimed = 0
  let dedupCount = 0
  let dedupBytesReclaimed = 0
  let signatureStripCount = 0

  function md5(text: string): string {
    return createHash('md5').update(text).digest('hex')
  }

  /**
   * Trim a string to head + tail lines when it exceeds the byte threshold.
   * Returns the original if under threshold.
   */
  function trimLargeOutput(text: string): string {
    const originalBytes = Buffer.byteLength(text, 'utf-8')
    if (originalBytes <= cfg.trimThresholdBytes) return text
    const lines = text.split('\n')
    if (lines.length <= cfg.trimMaxLines) return text
    const halfLines = Math.floor(cfg.trimMaxLines / 2)
    const head = lines.slice(0, halfLines)
    const tail = lines.slice(-halfLines)
    const trimmedCount = lines.length - cfg.trimMaxLines
    const result = [...head, `\n[... ${trimmedCount} lines trimmed by context filter ...]\n`, ...tail].join('\n')
    trimCount++
    trimBytesReclaimed += originalBytes - Buffer.byteLength(result, 'utf-8')
    return result
  }

  /**
   * The lines of `text` that fit in `maxBytes`, from the top, or null when
   * it fits (or is one line). The kept lines keep their place, so a reader's
   * line numbers stay true; the caller adds the note on what was left out.
   */
  function headLines(text: string, maxBytes: number): { head: string; kept: number; total: number } | null {
    if (Buffer.byteLength(text, 'utf-8') <= maxBytes) return null
    const lines = text.split('\n')
    if (lines.length <= 1) return null
    let bytes = 0
    let kept = 0
    while (kept < lines.length && bytes + Buffer.byteLength(lines[kept], 'utf-8') + 1 <= maxBytes) {
      bytes += Buffer.byteLength(lines[kept], 'utf-8') + 1
      kept++
    }
    kept = Math.max(kept, 1)
    trimCount++
    trimBytesReclaimed += Buffer.byteLength(text, 'utf-8') - bytes
    return { head: lines.slice(0, kept).join('\n'), kept, total: lines.length }
  }

  /** A file dump or search result cut to its head, with a note on how to see the rest. */
  function cutHead(text: string, kind: 'file' | 'search'): string {
    const cut = headLines(text, kind === 'search' ? cfg.searchTrimBytes : cfg.trimThresholdBytes)
    if (!cut) return text
    const rest = cut.total - cut.kept
    return kind === 'search'
      ? `${cut.head}\n[context filter: ${rest} more lines of matches left out. Narrow the pattern or the path.]`
      : `${cut.head}\n[context filter: output cut after line ${cut.kept} of ${cut.total}. Print a narrower range for more.]`
  }

  /** Strip signature blocks from the end of a string. */
  function stripSignatures(text: string): string {
    if (!cfg.stripSignatures) return text
    let result = text
    for (const pattern of SIGNATURE_PATTERNS) {
      const before = result
      result = result.replace(pattern, '')
      if (result !== before) signatureStripCount++
    }
    return result
  }

  /**
   * Deduplicate a content block. If the block (at or above dedupMinBytes)
   * was seen before, replace it with a short stub. Returns the original
   * on first encounter.
   */
  function dedup(text: string): string {
    if (Buffer.byteLength(text, 'utf-8') < cfg.dedupMinBytes) return text
    const hash = md5(text)
    const firstSeen = seenHashes.get(hash)
    if (firstSeen !== undefined) {
      const stub = `[duplicate content — first seen at turn ${firstSeen}, ${text.length} chars omitted]`
      dedupCount++
      dedupBytesReclaimed += text.length - stub.length
      return stub
    }
    seenHashes.set(hash, turnCounter)
    return text
  }

  /**
   * Run the strip → dedup → trim chain on a single text string.
   * Returns the original reference when nothing changed.
   */
  function filterText(text: string, kind: OutputKind = 'other'): string {
    let filtered = stripSignatures(text)
    filtered = dedup(filtered)
    if (kind === 'whole') return filtered
    filtered = kind === 'other' ? trimLargeOutput(filtered) : cutHead(filtered, kind)
    return filtered
  }

  /** A Read result's text cut to its head; numLines and the note follow the cut. */
  function filterRead(file: Record<string, unknown>): Record<string, unknown> | null {
    const content = dedup(stripSignatures(file.content as string))
    const cut = headLines(content, cfg.trimThresholdBytes)
    if (!cut) return content === file.content ? null : { ...file, content }
    const start = typeof file.startLine === 'number' ? file.startLine : 1
    const last = start + cut.kept - 1
    const total = typeof file.totalLines === 'number' ? file.totalLines : start + cut.total - 1
    const note = `[context filter: showed lines ${start}-${last} of ${total}. Read with offset=${last + 1} for more.]`
    return { ...file, content: `${cut.head}\n${note}`, numLines: cut.kept + 1 }
  }

  /**
   * Extract the primary text field from a structured tool-output object,
   * filter it, and return the rebuilt object. Returns `null` when the
   * output requires no modification.
   *
   * The SDK's built-in tools each return a typed object (BashOutput,
   * FileReadOutput, GrepOutput, etc.) — never a bare string. This
   * function handles each known shape so the filter actually fires.
   */
  function filterStructuredOutput(
    toolName: string,
    output: Record<string, unknown>,
    input?: Record<string, unknown>
  ): unknown | null {
    switch (toolName) {
      // Bash → { stdout: string, stderr: string, ... }. stdout is cut by what
      // the command prints (a file, a search, anything else); stderr as other.
      case 'Bash': {
        let changed = false
        const result = { ...output }
        if (typeof output.stdout === 'string') {
          const kind = typeof input?.command === 'string' ? bashOutputKind(input.command) : 'other'
          const filtered = filterText(output.stdout as string, kind)
          if (filtered !== output.stdout) {
            result.stdout = filtered
            changed = true
          }
        }
        if (typeof output.stderr === 'string') {
          const filtered = filterText(output.stderr as string)
          if (filtered !== output.stderr) {
            result.stderr = filtered
            changed = true
          }
        }
        return changed ? result : null
      }

      // Read → { type: 'text', file: { content: string, ... }, ... }
      // Falls through to generic handler when the expected shape doesn't match.
      case 'Read': {
        const file = output.file as Record<string, unknown> | undefined
        if (output.type === 'text' && file && typeof file.content === 'string') {
          const filtered = filterRead(file)
          return filtered ? { ...output, file: filtered } : null
        }
        return filterGenericObject(output)
      }

      // Grep → { content?: string, filenames: string[], ... }
      // Falls through to generic handler when content isn't a string.
      case 'Grep': {
        if (typeof output.content === 'string') {
          const filtered = filterText(output.content as string, 'search')
          if (filtered === output.content) return null
          return { ...output, content: filtered }
        }
        return filterGenericObject(output)
      }

      // Edit / Write → { content?: string, ... }
      // Falls through to generic handler when content isn't a string —
      // the SDK may structure the response differently.
      case 'Edit':
      case 'Write': {
        if (typeof output.content === 'string') {
          const filtered = filterText(output.content as string)
          if (filtered === output.content) return null
          return { ...output, content: filtered }
        }
        return filterGenericObject(output)
      }

      // Agent / Task subagent results → { content: [{ type, text }], ... }
      case 'Agent':
      case 'Task': {
        if (!Array.isArray(output.content)) return null
        return filterContentArray(output.content as unknown[]) ? { ...output, content: output.content } : null
      }

      default:
        // Generic fallback — handles unknown tools and SDK response shapes
        // that don't match the hardcoded cases above. Walks all string
        // fields in the output object and filters them individually.
        return filterGenericObject(output)
    }
  }

  /**
   * Generic fallback filter for arbitrary structured objects. Walks the
   * top-level keys and filters any string value through the full chain.
   * Returns a shallow copy with modified fields, or `null` when nothing
   * changed. Handles the common SDK pattern where tool_response carries
   * fields like `content`, `output`, `result`, or `text` as strings.
   */
  function filterGenericObject(output: Record<string, unknown>, kind: OutputKind = 'other'): unknown | null {
    let changed = false
    const result = { ...output }
    for (const key of Object.keys(output)) {
      const val = output[key]
      if (typeof val === 'string') {
        const filtered = filterText(val, kind)
        if (filtered !== val) {
          result[key] = filtered
          changed = true
        }
      } else if (Array.isArray(val)) {
        // Content array — `[{ type: 'text', text: '...' }, ...]`
        const copy = [...val]
        if (filterContentArray(copy, kind)) {
          result[key] = copy
          changed = true
        }
      }
    }
    return changed ? result : null
  }

  /**
   * Filter an array of content blocks in place. Returns true when at
   * least one block changed.
   */
  function filterContentArray(blocks: unknown[], kind: OutputKind = 'other'): boolean {
    let changed = false
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i] as Record<string, unknown> | null
      if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
      const filtered = filterText(block.text as string, kind)
      if (filtered !== block.text) {
        blocks[i] = { ...block, text: filtered }
        changed = true
      }
    }
    return changed
  }

  /**
   * Process a tool result through the filter chain:
   *   1. Signature strip
   *   2. Dedup
   *   3. Trim large outputs
   *
   * Returns `null` when the output requires no modification (caller should
   * NOT set updatedToolOutput in that case — the SDK uses the original).
   */
  function filterToolOutput(toolName: string, output: unknown, input?: unknown): unknown | null {
    if (!cfg.enabled) return null

    const kind: OutputKind = WHOLE_OUTPUT_TOOL.test(toolName) ? 'whole' : 'other'

    // String output — MCP tool results arrive as plain strings.
    if (typeof output === 'string') {
      const filtered = filterText(output, kind)
      return filtered !== output ? filtered : null
    }

    // Structured content array — `[{ type: 'text', text: '...' }, ...]`
    if (Array.isArray(output)) {
      const copy = [...output]
      return filterContentArray(copy, kind) ? copy : null
    }

    // Structured tool-output objects (Bash, Read, Grep, Edit, etc.).
    if (typeof output === 'object' && output !== null) {
      if (kind === 'whole') return filterGenericObject(output as Record<string, unknown>, kind)
      return filterStructuredOutput(
        toolName,
        output as Record<string, unknown>,
        input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined
      )
    }

    return null
  }

  /** Advance the turn counter. Call once per assistant turn. */
  function advanceTurn(): void {
    turnCounter++
  }

  /** Reset dedup state. Call on session recycle. Telemetry counters are
   *  intentionally NOT reset here — they accumulate across the session's
   *  full lifetime so `stats()` reflects total reclaim, not just since the
   *  last recycle. */
  function reset(): void {
    seenHashes.clear()
    turnCounter = 0
  }

  /** Live-update configuration (hot-reload from configStore). */
  function updateConfig(patch: Partial<ContextFilterConfig>): void {
    Object.assign(cfg, patch)
  }

  /** Snapshot of accumulated filter telemetry, for observability. */
  function stats(): {
    trimCount: number
    trimBytesReclaimed: number
    dedupCount: number
    dedupBytesReclaimed: number
    signatureStripCount: number
    seenHashes: number
    turnCounter: number
  } {
    return {
      trimCount,
      trimBytesReclaimed,
      dedupCount,
      dedupBytesReclaimed,
      signatureStripCount,
      seenHashes: seenHashes.size,
      turnCounter
    }
  }

  return { filterToolOutput, advanceTurn, reset, updateConfig, stats }
}

export type ContextFilter = ReturnType<typeof createContextFilter>
