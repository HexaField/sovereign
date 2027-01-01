// Edit matching for the local-llm Edit tool: exact first, then two
// deterministic tiers, never indentation-insensitive and never similarity.
// The tier order follows OpenCode, Qwen Code and Pi: (1) exact, (2) Unicode
// quote/dash/space folding, (3) whole-line matching with trailing whitespace
// ignored. Every tier returns spans of the file's real text, so the caller
// replaces what is on disk, not the model's old_string.
//
// On a miss, `missHint` says so in a way the model can act on without a new
// Read: "already applied" when new_string is in the file, else the closest
// numbered lines found by whitespace-free line voting.

export type MatchTier = 'exact' | 'unicode' | 'trailing-whitespace'

export interface Span {
  start: number
  end: number
}

export interface MatchResult {
  tier: MatchTier
  spans: Span[]
}

// Each entry maps one UTF-16 unit to one ASCII unit, so folding keeps offsets.
const FOLD: Record<string, string> = {
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '′': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '‟': '"',
  '″': '"',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '―': '-',
  '−': '-',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  '　': ' '
}
const FOLD_RE = new RegExp(`[${Object.keys(FOLD).join('')}]`, 'g')

/** Smart quotes to ASCII quotes, the dash family to `-`, odd spaces to a space. Keeps the length. */
export function foldUnicode(text: string): string {
  return text.replace(FOLD_RE, (c) => FOLD[c] ?? c)
}

function findAll(haystack: string, needle: string): Span[] {
  const spans: Span[] = []
  if (!needle) return spans
  let from = 0
  for (;;) {
    const idx = haystack.indexOf(needle, from)
    if (idx === -1) return spans
    spans.push({ start: idx, end: idx + needle.length })
    from = idx + needle.length
  }
}

/** Whole lines of `content` that equal the lines of `old` after folding and `trimEnd`. */
function findLineMatches(content: string, old: string): Span[] {
  const want = old.split('\n')
  const takesNewline = want.length > 1 && want[want.length - 1] === ''
  if (takesNewline) want.pop()
  const key = (line: string) => foldUnicode(line).trimEnd()
  const wanted = want.map(key)
  const lines = content.split('\n')
  const starts: number[] = []
  let offset = 0
  for (const line of lines) {
    starts.push(offset)
    offset += line.length + 1
  }
  const spans: Span[] = []
  for (let i = 0; i + wanted.length <= lines.length; ) {
    let ok = true
    for (let j = 0; j < wanted.length && ok; j++) ok = key(lines[i + j]) === wanted[j]
    if (!ok) {
      i++
      continue
    }
    const last = i + wanted.length - 1
    // Without a final newline the span stops before the last line's CR, so a CRLF ending stays.
    const lastLine = lines[last]
    const end = takesNewline
      ? starts[last] + lastLine.length + (last < lines.length - 1 ? 1 : 0)
      : starts[last] + lastLine.length - (lastLine.endsWith('\r') ? 1 : 0)
    spans.push({ start: starts[i], end })
    i += wanted.length
  }
  return spans
}

/** The first tier that finds `old` in `content`, with every match of that tier. Null when none does. */
export function findMatches(content: string, old: string): MatchResult | null {
  const exact = findAll(content, old)
  if (exact.length > 0) return { tier: 'exact', spans: exact }
  const foldedContent = foldUnicode(content)
  const foldedOld = foldUnicode(old)
  if (foldedContent !== content || foldedOld !== old) {
    const folded = findAll(foldedContent, foldedOld)
    if (folded.length > 0) return { tier: 'unicode', spans: folded }
  }
  const lines = findLineMatches(content, old)
  if (lines.length > 0) return { tier: 'trailing-whitespace', spans: lines }
  return null
}

/** new_string as written into the span: CRLF when the span uses CRLF and new_string has no CR. */
export function adaptLineEndings(realText: string, newString: string): string {
  if (realText.includes('\r\n') && !newString.includes('\r')) return newString.replace(/\n/g, '\r\n')
  return newString
}

/** 1-based line number of a character offset. */
export function lineOf(content: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < content.length; i++) if (content.charCodeAt(i) === 10) line++
  return line
}

/** `cat -n` style lines, as Read shows them: 6-wide number, a tab, the text (cut at 200 chars). */
export function numberLines(lines: string[], firstLineNo: number): string {
  return lines
    .map((line, i) => {
      const text = line.replace(/\r$/, '')
      return `${String(firstLineNo + i).padStart(6, ' ')}\t${text.length > 200 ? `${text.slice(0, 200)}…` : text}`
    })
    .join('\n')
}

const HINT_LINES = 12
const ALREADY_APPLIED_MIN_CHARS = 20

/** What to tell the model when old_string is in no tier. */
export function missHint(content: string, oldString: string, newString: string): string {
  const trimmedNew = newString.trim()
  if (
    trimmedNew.length >= ALREADY_APPLIED_MIN_CHARS &&
    (content.includes(newString) || foldUnicode(content).includes(foldUnicode(newString)))
  ) {
    return 'new_string is already in the file, so this edit may already be applied. Read the file to check.'
  }

  const squash = (line: string) => foldUnicode(line).replace(/\s+/g, '')
  const fileLines = content.split('\n')
  const oldLines = oldString.split('\n')
  const index = new Map<string, number[]>()
  fileLines.forEach((line, i) => {
    const k = squash(line)
    if (!k) return
    const at = index.get(k)
    if (at) at.push(i)
    else index.set(k, [i])
  })
  const votes = new Map<number, number>()
  let nonBlank = 0
  oldLines.forEach((line, j) => {
    const k = squash(line)
    if (!k) return
    nonBlank++
    for (const i of index.get(k) ?? []) votes.set(i - j, (votes.get(i - j) ?? 0) + 1)
  })
  let best = -1
  let bestVotes = 0
  for (const [start, n] of votes) {
    if (n > bestVotes || (n === bestVotes && start < best)) {
      best = start
      bestVotes = n
    }
  }
  if (nonBlank === 0 || bestVotes < Math.ceil(nonBlank / 2)) {
    return 'No similar lines were found. Read the file again to see its current text.'
  }
  let firstDiff = 0
  while (firstDiff < oldLines.length && fileLines[best + firstDiff] === oldLines[firstDiff]) firstDiff++
  const from = Math.max(0, best + firstDiff - 3)
  const shown = fileLines.slice(from, from + HINT_LINES)
  return `The closest lines in the file are:\n${numberLines(shown, from + 1)}\nCopy old_string exactly from these lines (without the line numbers) and try again.`
}

const SNIPPET_CONTEXT = 3
const SNIPPET_MAX_LINES = 24
const SNIPPET_MAX = 3

/** Numbered lines around each written region of `updated` (spans are offsets in `updated`). */
export function changeSnippets(updated: string, written: Span[]): string {
  const lines = updated.split('\n')
  const parts: string[] = []
  for (const span of written.slice(0, SNIPPET_MAX)) {
    const first = Math.max(1, lineOf(updated, span.start) - SNIPPET_CONTEXT)
    const last = Math.min(lines.length, lineOf(updated, Math.max(span.start, span.end - 1)) + SNIPPET_CONTEXT)
    const count = last - first + 1
    const shown = lines.slice(first - 1, first - 1 + Math.min(count, SNIPPET_MAX_LINES))
    const more = count > SNIPPET_MAX_LINES ? `\n[… ${count - SNIPPET_MAX_LINES} more lines]` : ''
    parts.push(numberLines(shown, first) + more)
  }
  if (written.length > SNIPPET_MAX) parts.push(`[${written.length - SNIPPET_MAX} more changes not shown]`)
  return parts.join('\n…\n')
}
