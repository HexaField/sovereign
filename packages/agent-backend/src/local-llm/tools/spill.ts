// Large tool outputs: keep the head and the tail for the model and save the
// full text to a file it can Grep or Read with an offset (OpenCode's
// truncation.ts, mini-SWE-agent's head and tail). Test failures and stack
// traces sit at the end of an output, so a head-only cut drops what matters.

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

/** Spill files kept per session. Local-llm sessions have no end, so the oldest go first. */
export const DEFAULT_MAX_SPILL_FILES = 20

/** Write `text` to a new file in `dir` and return its path. Keeps the newest `maxFiles` files. Throws on a write error. */
export function saveSpill(dir: string, text: string, label: string, maxFiles = DEFAULT_MAX_SPILL_FILES): string {
  fs.mkdirSync(dir, { recursive: true })
  const safe = label.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'output'
  // A sortable time prefix: the names order by age, so pruning needs no stat.
  const file = path.join(dir, `${Date.now().toString().padStart(14, '0')}-${safe}-${randomUUID().slice(0, 8)}.txt`)
  fs.writeFileSync(file, text, 'utf-8')
  const names = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.txt'))
    .sort()
  for (const old of names.slice(0, Math.max(0, names.length - maxFiles))) {
    fs.rmSync(path.join(dir, old), { force: true })
  }
  return file
}

/**
 * `text` cut to about `limit` characters: 40% head, 60% tail, both snapped to
 * line breaks, with the elided count between them. `savedPath` adds the line
 * that tells the model where the full text is; `saveError` says it was lost.
 */
export function headAndTail(text: string, limit: number, savedPath?: string, saveError?: string): string {
  if (text.length <= limit) return text
  const headBudget = Math.floor(limit * 0.4)
  const tailBudget = limit - headBudget
  let headEnd = headBudget
  const lastBreak = text.lastIndexOf('\n', headBudget)
  if (lastBreak > headBudget / 2) headEnd = lastBreak
  let tailStart = text.length - tailBudget
  const nextBreak = text.indexOf('\n', tailStart)
  if (nextBreak !== -1 && nextBreak - tailStart < tailBudget / 2) tailStart = nextBreak + 1
  const elided = text.slice(headEnd, tailStart)
  const elidedLines = elided.split('\n').length - 1
  const where = savedPath
    ? `Full output saved to ${savedPath}. Use Grep or Read with offset to see more.`
    : saveError
      ? `The full output could not be saved (${saveError}).`
      : undefined
  return (
    `${text.slice(0, headEnd)}\n\n[… ${elided.length} characters elided (${elidedLines} lines) …]\n\n` +
    `${text.slice(tailStart)}${where ? `\n\n${where}` : ''}`
  )
}
