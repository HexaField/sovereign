// One file's unified diff split into hunks. A hunk runs for exactly the line
// counts its header gives, so a removed line whose text starts with "-- "
// (shown as "--- …") or an added "++ …" line is content, never a file header.

import type { ScmHunk } from './types.js'

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

export interface ParsedFileDiff {
  binary: boolean
  hunks: ScmHunk[]
}

/** Parse the output of `git diff` for a single file (two-way diffs only, not combined `@@@` diffs). */
export function parseFileDiff(text: string): ParsedFileDiff {
  const lines = text.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const hunks: ScmHunk[] = []
  let binary = false
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const m = HUNK_HEADER.exec(line)
    if (!m) {
      if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') binary = true
      i++
      continue
    }
    const hunk: ScmHunk = {
      header: line,
      oldStart: Number(m[1]),
      oldLines: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newLines: m[4] === undefined ? 1 : Number(m[4]),
      lines: []
    }
    let oldLeft = hunk.oldLines
    let newLeft = hunk.newLines
    i++
    while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const l = lines[i]
      const c = l[0]
      if (c === ' ' || l === '') {
        // An empty line is a context line whose leading space was stripped (some tools do this).
        oldLeft--
        newLeft--
        hunk.lines.push(l === '' ? ' ' : l)
      } else if (c === '-') {
        oldLeft--
        hunk.lines.push(l)
      } else if (c === '+') {
        newLeft--
        hunk.lines.push(l)
      } else if (c === '\\') {
        hunk.lines.push(l)
      } else break
      i++
    }
    // "\ No newline at end of file" after the last counted line belongs to this hunk.
    while (i < lines.length && lines[i].startsWith('\\')) hunk.lines.push(lines[i++])
    hunks.push(hunk)
  }
  return { binary, hunks }
}
