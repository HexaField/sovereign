import type { DiffLine } from './diff-parser.js'

export interface SplitLinePair {
  left: DiffLine | null
  right: DiffLine | null
}

/** Side-by-side rows: context on both sides, a run of deletions paired with the run of additions after it. */
export function pairLinesForSplit(lines: DiffLine[]): SplitLinePair[] {
  const pairs: SplitLinePair[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.type === 'context' || line.type === 'header') {
      pairs.push({ left: line, right: line })
      i++
      continue
    }
    const dels: DiffLine[] = []
    while (i < lines.length && lines[i].type === 'del') dels.push(lines[i++])
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i].type === 'add') adds.push(lines[i++])
    const maxLen = Math.max(dels.length, adds.length)
    for (let j = 0; j < maxLen; j++) {
      pairs.push({ left: j < dels.length ? dels[j] : null, right: j < adds.length ? adds[j] : null })
    }
  }
  return pairs
}
