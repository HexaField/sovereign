#!/usr/bin/env node
// Context review: one window (default 7 days) of how Claude sessions use and
// spend context. Prints Markdown.
//
//   node bin/sovereign-context-review.mjs [--days 7] [--data ~/.sovereign/data]
//                                          [--projects ~/.claude/projects]
//
// The computation lives in @sovereign/context-metrics (the same package
// `GET /api/system/context` serves). This script is a thin CLI over it:
// collect → review → Markdown. Run `pnpm --filter @sovereign/context-metrics
// build` first — the script imports the compiled dist.

import os from 'node:os'
import path from 'node:path'

const args = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt
}
const home = os.homedir()
const days = Number(opt('days', '7'))
const dataDir = opt('data', path.join(home, '.sovereign', 'data'))
const projectsDir = opt('projects', path.join(home, '.claude', 'projects'))

let pkg
try {
  pkg = await import(new URL('../packages/context-metrics/dist/index.js', import.meta.url).href)
} catch {
  console.error(
    'context-metrics is not built. Run: pnpm --filter @sovereign/context-metrics build'
  )
  process.exit(1)
}

const until = Date.now()
const collected = pkg.collectContext({ dataDir, projectsDir })
const review = pkg.buildReview(collected, { days, until })
console.log(pkg.renderReviewMarkdown(review))
