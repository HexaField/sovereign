// One way to spawn git for the whole server. Every git process goes through
// one limiter with two lanes, gets a timeout, and never prompts.
//
// Each spawn blocks the event loop while Node forks the server process, so a
// burst of git calls (one thread can touch dozens of repos) starved every
// request. Four at a time keeps the server responsive. Interactive calls (a
// status, a one-file diff, a log the user waits on) start before queued
// background work (git-context builds, the work-graph overlay, repo tracking,
// graphcoder checkouts), and one slot is kept for them, so a long background
// build never queues them.

import { execFile } from 'node:child_process'

export type GitLane = 'interactive' | 'background'

/** Local git commands. A hung git (an `index.lock` wait, a stuck hook) frees its slot after this. */
export const GIT_TIMEOUT_MS = 30_000
/** pull, push, fetch: network and credential helpers. */
export const GIT_NETWORK_TIMEOUT_MS = 120_000

export type LaneLimiter = <T>(lane: GitLane, fn: () => Promise<T>) => Promise<T>

/**
 * Runs at most `max` tasks at once. Interactive tasks start before waiting
 * background tasks; background tasks never take the last `reserved` slots.
 * Each lane starts its waiters in FIFO order. A failed task frees its slot.
 */
export function createLaneLimiter(max: number, opts: { reserved?: number } = {}): LaneLimiter {
  const backgroundMax = Math.max(1, max - (opts.reserved ?? 0))
  let running = 0
  const waiting: Record<GitLane, Array<() => void>> = { interactive: [], background: [] }

  const canStart = (lane: GitLane) => running < (lane === 'interactive' ? max : backgroundMax)

  function dispatch(): void {
    while (waiting.interactive.length && canStart('interactive')) {
      running++
      waiting.interactive.shift()!()
    }
    while (waiting.background.length && canStart('background')) {
      running++
      waiting.background.shift()!()
    }
  }

  return async (lane, fn) => {
    if (canStart(lane) && (lane === 'interactive' || !waiting.interactive.length)) running++
    else await new Promise<void>((resolve) => waiting[lane].push(resolve))
    try {
      return await fn()
    } finally {
      running--
      dispatch()
    }
  }
}

const gitLimiter = createLaneLimiter(4, { reserved: 1 })

export interface RunGitOptions {
  /** Default `interactive`. */
  lane?: GitLane
  /** Default GIT_TIMEOUT_MS. */
  timeoutMs?: number
  /** Default 10 MB. */
  maxBuffer?: number
  /** Exit codes besides 0 whose stdout is a result (`git diff --no-index` exits 1 on a difference). */
  okExitCodes?: number[]
}

/** Runs `git <args>` in `cwd` through the shared limiter; resolves to stdout (untrimmed). */
export function runGit(cwd: string, args: string[], opts: RunGitOptions = {}): Promise<string> {
  const timeout = opts.timeoutMs ?? GIT_TIMEOUT_MS
  return gitLimiter(
    opts.lane ?? 'interactive',
    () =>
      new Promise<string>((resolve, reject) => {
        execFile(
          'git',
          args,
          {
            cwd,
            timeout,
            maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
          },
          (err, stdout) => {
            if (!err) return resolve(stdout)
            const e = err as Error & { code?: number | string; killed?: boolean; signal?: string | null }
            if (typeof e.code === 'number' && opts.okExitCodes?.includes(e.code)) return resolve(stdout)
            if (e.killed && e.signal) e.message = `git ${args[0] ?? ''} timed out after ${timeout} ms: ${e.message}`
            reject(e)
          }
        )
      })
  )
}
