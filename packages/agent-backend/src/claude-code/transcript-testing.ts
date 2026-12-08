// Test support: a transcript shaped like Claude Code's, and the whole-file read
// that the tail and incremental readers are checked against.

import fs from 'node:fs'
import { normalizeClaudeCodeEntry } from './history.js'

/** A transcript with tool loops, compactions (before and after a reply), hook output and repeated prompts. */
export function transcriptLines(rounds: number, pad = 200): string[] {
  let seed = 7
  const rand = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647
  let ts = Date.UTC(2026, 0, 1)
  const lines: string[] = []
  const emit = (entry: object, step = 4_000) => {
    ts += step
    lines.push(JSON.stringify({ ...entry, timestamp: new Date(ts).toISOString() }))
  }
  const compact = () =>
    emit({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 1000 } })
  const hook = () =>
    emit({ type: 'attachment', attachment: { type: 'hook_success', hookEvent: 'SessionStart', stdout: 'ok' } })
  hook()
  for (let r = 0; r < rounds; r++) {
    // Some prompts repeat within the parser's 10 s dedup window.
    const prompt = r % 11 === 3 ? 'again' : `request ${r}`
    emit({ type: 'user', message: { role: 'user', content: prompt } })
    if (r % 11 === 3) emit({ type: 'user', message: { role: 'user', content: prompt } }, 100)
    if (r % 13 === 5) hook()
    const calls = Math.floor(rand() * 4)
    for (let c = 0; c < calls; c++) {
      const id = `toolu_${r}_${c}`
      emit({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { c } }] }
      })
      emit({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(pad) }] }
      })
      if (rand() < 0.1) compact()
    }
    // A few rounds get no reply at all.
    if (r % 17 !== 8) {
      emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `reply ${r}` }] } })
    }
    if (r % 9 === 4) compact()
  }
  return lines
}

/** Every normalized message of a transcript. */
export function readAll(file: string): any[] {
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .flatMap((line) => {
      try {
        const message = normalizeClaudeCodeEntry(JSON.parse(line))
        return message ? [message] : []
      } catch {
        return []
      }
    })
}
