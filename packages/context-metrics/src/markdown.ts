// Markdown renderer for a ContextReview — the exact report
// `bin/sovereign-context-review.mjs` prints. The script calls this; the
// endpoint never does. Any change here changes the script's output.

import type { ContextReview } from './types.js'

const fmt = (n: number): string => Math.round(n).toLocaleString('en-US')
const pct = (a: number, b: number): string => (b ? `${((a / b) * 100).toFixed(1)}%` : '–')
const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

export function renderReviewMarkdown(review: ContextReview): string {
  const { since, until, files, usage, byKind, sessionStats, seen, tools, toolCalls, cold, coldBySession } = review
  const { strategies, filter, untimedMetrics: untimed } = review

  const out: string[] = []
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  out.push(`# Context review: ${day(since)} to ${day(until)}`, '')
  out.push('## Prompt cache', '')
  out.push('| Measure | Value |', '|---|---|')
  out.push(`| Transcripts | ${fmt(files)} |`)
  out.push(`| API calls | ${fmt(usage.calls)} |`)
  out.push(`| Cache reads | ${fmt(usage.read)} tokens |`)
  out.push(`| Cache writes | ${fmt(usage.write)} tokens |`)
  out.push(`| Cache hit rate (reads / reads + writes) | ${pct(usage.read, usage.read + usage.write)} |`)
  out.push(`| Output | ${fmt(usage.output)} tokens |`)
  out.push(
    `| Cold rewrites after > 60 min idle | ${fmt(cold.idle.n)} calls, ${fmt(cold.idle.tok)} tokens (${pct(cold.idle.tok, usage.write)} of writes) |`
  )
  out.push(
    `| Cold rewrites without idle (restart, model switch) | ${fmt(cold.other.n)} calls, ${fmt(cold.other.tok)} tokens |`
  )
  const topCold = [...coldBySession].sort((a, b) => b[1] - a[1]).slice(0, 5)
  if (topCold.length) out.push('', `Most cold-rewrite tokens: ${topCold.map(([s, n]) => `${s} ${fmt(n)}`).join(', ')}.`)

  out.push('', '## Threads and subagents', '')
  out.push(
    '| Kind | Sessions | Calls | Cache reads | Share | Avg prompt | Prompt tokens in calls < 100k / 100–200k / 200–400k / > 400k |',
    '|---|---|---|---|---|---|---|'
  )
  for (const [k, s] of [...byKind].sort((a, b) => b[1].read - a[1].read)) {
    const total = s.bands.reduce((a, b) => a + b, 0)
    out.push(
      `| ${k} | ${fmt(s.sessions)} | ${fmt(s.calls)} | ${fmt(s.read)} | ${pct(s.read, usage.read)} | ${fmt(total / (s.calls || 1))} | ${s.bands.map((b) => pct(b, total)).join(' / ')} |`
    )
  }
  for (const [k, s] of byKind)
    if (s.compactions.length)
      out.push(
        '',
        `SDK compactions (${k}): ${fmt(s.compactions.length)}, median ${fmt(median(s.compactions))} tokens before.`
      )
  out.push('', '### Most cache reads', '')
  out.push('| Session | Kind | Label | Calls | Cache reads | Max prompt |', '|---|---|---|---|---|---|')
  for (const s of [...sessionStats].sort((a, b) => b.read - a.read).slice(0, 10))
    out.push(
      `| ${s.id.slice(0, 8)} | ${s.kind} | ${s.label ?? ''} | ${fmt(s.calls)} | ${fmt(s.read)} | ${fmt(s.maxPrompt)} |`
    )

  out.push('', '## Tool results the model saw (after the filter)', '')
  out.push('| Kind | Tool | Results | Characters |', '|---|---|---|---|')
  for (const [key, a] of [...seen.tools].sort((x, y) => y[1].chars - x[1].chars).slice(0, 15)) {
    const [k, name] = key.split('\t')
    out.push(`| ${k} | ${name} | ${fmt(a.n)} | ${fmt(a.chars)} |`)
  }
  out.push('', '| Bash command | Runs | Characters |', '|---|---|---|')
  for (const [head, a] of [...seen.bash].sort((x, y) => y[1].chars - x[1].chars).slice(0, 10))
    out.push(`| \`${head.replace(/[|`]/g, '')}\` | ${fmt(a.n)} | ${fmt(a.chars)} |`)

  out.push('', '## Tool calls', '')
  out.push('| Tool | Calls | Share |', '|---|---|---|')
  for (const [name, n] of [...tools].sort((a, b) => b[1] - a[1]).slice(0, 20))
    out.push(`| ${name} | ${fmt(n)} | ${pct(n, toolCalls)} |`)
  out.push(`| **All** | **${fmt(toolCalls)}** | |`)

  out.push('', '## Context management (server log)', '')
  if (!strategies.length && !filter.results) {
    out.push(`No timed \`[metrics]\` lines in this window (${fmt(untimed)} older lines have no time).`)
  } else {
    out.push('| Measure | Value |', '|---|---|')
    out.push(
      `| Local-LLM context-strategy passes, median saved | ${fmt(strategies.length)}, ${median(strategies.map((s) => s.savedPct)).toFixed(1)}% |`
    )
    out.push(
      `| Tool-output filter (threads and subagents) | ${fmt(filter.hit)} of ${fmt(filter.results)} results trimmed, ${pct(filter.trimmed, filter.out)} of the raw tool responses |`
    )
  }
  return out.join('\n')
}
