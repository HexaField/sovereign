// Shared by s54, s55 and s57: seed production-shaped Claude Code transcripts into
// the Sovereign container, and time a request while probing /health.

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { SovereignClient } from './client.js'
import type { ScenarioContext } from './scenario.js'
import { waitForThreadIdle } from './wait.js'

const GENERATOR = fileURLToPath(new URL('../fixtures/gen-transcript.mjs', import.meta.url))
const MB = 1024 * 1024
const PROBE_INTERVAL_MS = 100

/** What seeding needs of a scenario's context; UI scripts have only this much. */
type SeedContext = Pick<ScenarioContext, 'client' | 'composeFile'>

export const TRANSCRIPT_SIZES = [
  { label: '10MB', bytes: 10 * MB, bigEvery: 200, seed: 10 },
  { label: '80MB', bytes: 80 * MB, bigEvery: 200, seed: 80 },
  { label: '160MB', bytes: 160 * MB, bigEvery: 80, seed: 160 }
] as const

export interface SeededThread {
  label: string
  threadId: string
  sessionFile: string
  bytes: number
}

/** Asynchronous: a blocked runner would miss the server closing its idle keep-alive sockets. */
function inContainer(ctx: SeedContext, args: string[], opts: { env?: string[]; input?: string } = {}): Promise<string> {
  const env = (opts.env ?? []).flatMap((e) => ['-e', e])
  return new Promise((resolve, reject) => {
    const child = execFile(
      'docker',
      ['compose', '-f', ctx.composeFile, 'exec', '-T', ...env, 'sovereign', ...args],
      { maxBuffer: 64 * MB },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    )
    child.stdin?.end(opts.input)
  })
}

/** The transcript path Claude Code uses for a thread, from its persisted session state. */
async function sessionFileOf(ctx: SeedContext, threadId: string): Promise<string> {
  const state = `/data/data/agent-backend/claude-code-state/${encodeURIComponent(threadId)}.json`
  for (let attempt = 0; ; attempt++) {
    try {
      const file = JSON.parse(await inContainer(ctx, ['cat', state])).data?.sessionFile
      if (file) return file
    } catch (err) {
      if (attempt >= 20) throw err
    }
    if (attempt >= 20) throw new Error(`no sessionFile in ${state}`)
    await sleep(250)
  }
}

/** The thread's history log, once it holds a prompt with `marker` and the mock's echo of it. */
export async function historyLogWith(ctx: SeedContext, threadId: string, marker: string): Promise<string[]> {
  const log = `/data/data/agent-backend/history/${encodeURIComponent(threadId)}.jsonl`
  const deadline = Date.now() + 120_000
  for (;;) {
    // grep runs beside the server, so waiting here costs it nothing.
    const found = await inContainer(ctx, ['sh', '-c', `grep -c -- "$0" "$1" || true`, marker, log])
    if (Number(found) >= 2) return (await inContainer(ctx, ['cat', log])).split('\n').filter(Boolean)
    if (Date.now() > deadline) throw new Error(`history log of ${threadId} never got ${marker}`)
    await sleep(250)
  }
}

/**
 * Create one thread per size, run one real turn so Claude Code registers the
 * session, then overwrite its transcript with a generated one.
 */
export async function seedTranscriptThreads(
  ctx: SeedContext,
  prefix: string,
  sizes: readonly (typeof TRANSCRIPT_SIZES)[number][] = TRANSCRIPT_SIZES
): Promise<SeededThread[]> {
  const generator = readFileSync(GENERATOR, 'utf-8')
  const seeded: SeededThread[] = []
  await ctx.client.connectWs(['chat', 'threads'])
  for (const size of sizes) {
    const thread = await ctx.client.createThread({ label: `${prefix}-${size.label}-${Date.now()}` })
    await ctx.client.sendMessage(thread.id, 'seed turn')
    await waitForThreadIdle(ctx.client, thread.id, 60_000)
    // The seed turn's history sync reads the transcript: let it finish before overwriting.
    await historyLogWith(ctx, thread.id, 'seed turn')
    const sessionFile = await sessionFileOf(ctx, thread.id)
    const report = JSON.parse(
      await inContainer(ctx, ['node', '--input-type=module', '-'], {
        input: generator,
        env: [
          `SWT_OUT=${sessionFile}`,
          `SWT_BYTES=${size.bytes}`,
          `SWT_BIG_EVERY=${size.bigEvery}`,
          `SWT_SEED=${size.seed}`
        ]
      })
    )
    console.log(`   seeded ${size.label}: ${(report.bytes / MB).toFixed(1)} MB, ${report.lines} lines`)
    seeded.push({ label: size.label, threadId: thread.id, sessionFile, bytes: report.bytes })
  }
  // Flush the fixtures now, so their write-back does not stall the server's renames while it is timed.
  await inContainer(ctx, ['sync'])
  ctx.client.disconnectWs()
  return seeded
}

export async function removeSeededThreads(ctx: SeedContext, seeded: SeededThread[]): Promise<void> {
  for (const s of seeded) {
    await inContainer(ctx, ['rm', '-f', s.sessionFile])
    await ctx.client.deleteThread(s.threadId)
  }
}

export interface Probed<T> {
  result: T
  durationMs: number
  /** Longest /health round trip while the call ran: what every other request waited. */
  worstHealthMs: number
}

/** Time `call` while sending GET /health every 100 ms, without waiting for earlier probes. */
export async function probed<T>(client: SovereignClient, call: () => Promise<T>): Promise<Probed<T>> {
  const probes: Promise<number>[] = []
  const probe = () => {
    const start = performance.now()
    const elapsed = () => performance.now() - start
    // A probe that fails counts as a wait without end, so the verdict fails.
    probes.push(client.health().then(elapsed, () => Infinity))
  }
  probe()
  const timer = setInterval(probe, PROBE_INTERVAL_MS)
  try {
    await sleep(PROBE_INTERVAL_MS * 1.5)
    const start = performance.now()
    const result = await call()
    const durationMs = performance.now() - start
    clearInterval(timer)
    const worstHealthMs = Math.max(...(await Promise.all(probes)))
    return { result, durationMs, worstHealthMs }
  } finally {
    clearInterval(timer)
  }
}

export interface Row {
  size: string
  op: string
  ms: number
  worstHealthMs: number
  detail: string
  budgetMs: number
}

export const HEALTH_BUDGET_MS = 500

/** Print the timing table and turn the rows into a scenario verdict. */
export function verdict(rows: Row[], problems: string[]) {
  console.log('\n   size    operation              ms   worst /health ms   detail')
  for (const r of rows) {
    console.log(
      `   ${r.size.padEnd(7)} ${r.op.padEnd(18)} ${r.ms.toFixed(0).padStart(6)} ${r.worstHealthMs.toFixed(0).padStart(18)}   ${r.detail}`
    )
    if (r.ms > r.budgetMs) problems.push(`${r.size} ${r.op} took ${r.ms.toFixed(0)}ms > ${r.budgetMs}ms`)
    if (r.worstHealthMs > HEALTH_BUDGET_MS) {
      problems.push(`${r.size} ${r.op} held /health ${r.worstHealthMs.toFixed(0)}ms > ${HEALTH_BUDGET_MS}ms`)
    }
  }
  const worst = Math.max(0, ...rows.map((r) => r.worstHealthMs))
  return {
    passed: problems.length === 0,
    summary: problems.length ? problems.join('; ') : `all within budget; worst /health wait ${worst.toFixed(0)}ms`,
    metrics: { rows, worstHealthMs: worst },
    samples: rows.map((r) => ({ name: `${r.size} ${r.op}`, durationMs: r.ms }))
  }
}
