// What the UI lane's scripts share: run.sh's arguments, the production guard,
// checks, polling and the Sovereign API.

import path from 'node:path'

const args = process.argv.slice(2)
const arg = (name: string, fallback: string): string => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
export const base = arg('sovereign-url', 'http://localhost:5811').replace(/\/$/, '')
export const outDir = path.resolve(arg('out', '.screenshots'))
export const prefix = arg('prefix', 'after')
export const baseline = args.includes('--baseline')
// SAFETY: like the runner, refuse the production port.
if (base.includes(':5801')) {
  console.error('✗ REFUSED — sovereign-url points at port 5801 (production).')
  process.exit(1)
}

export const problems: string[] = []
export const check = (ok: boolean, msg: string): void => {
  if (!ok) problems.push(msg)
  console.log(`${ok ? '✓' : '✗'} ${msg}`)
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  })
  if (!res.ok) throw new Error(`${method} ${url}: HTTP ${res.status} ${await res.text()}`)
  const text = await res.text()
  return (text ? JSON.parse(text) : undefined) as T
}

/** Poll until `done`; false when it never was (the caller reports it). */
export async function until(done: () => Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await done().catch(() => false)) return true
    await sleep(150)
  }
  return false
}

export async function waitUntilSteady(): Promise<void> {
  let ok = 0
  for (let i = 0; i < 120 && ok < 5; i++) {
    ok = (await fetch(`${base}/health`)
      .then((r) => r.ok)
      .catch(() => false))
      ? ok + 1
      : 0
    await sleep(1000)
  }
  if (ok < 5) throw new Error('Sovereign did not settle')
}

/** Run a UI script, print the verdict and exit with it. */
export function finish(run: () => Promise<void>): void {
  run()
    .catch((e) => {
      console.error(e)
      problems.push(String(e))
    })
    .finally(() => {
      console.log(problems.length ? `\n✗ ${problems.length} problem(s)` : '\n✓ UI lane passed')
      process.exit(problems.length ? 1 : 0)
    })
}
