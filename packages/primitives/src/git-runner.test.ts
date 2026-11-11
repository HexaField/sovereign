import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createLaneLimiter, runGit, GIT_TIMEOUT_MS, GIT_NETWORK_TIMEOUT_MS } from './git-runner.js'

const tick = () => new Promise((r) => setImmediate(r))

function gate() {
  let open!: () => void
  const done = new Promise<void>((r) => (open = r))
  return { open, done }
}

describe('createLaneLimiter', () => {
  it('runs at most max tasks at once and frees the slot of a failed task', async () => {
    const run = createLaneLimiter(2, { reserved: 0 })
    let active = 0
    let peak = 0
    const gates = Array.from({ length: 4 }, gate)
    const results = gates.map((g, i) =>
      run('interactive', async () => {
        peak = Math.max(peak, ++active)
        await g.done
        active--
        if (i === 0) throw new Error('task 0')
        return i
      }).catch((e: Error) => e.message)
    )
    await tick()
    for (const g of gates) g.open()
    expect(await Promise.all(results)).toEqual(['task 0', 1, 2, 3])
    expect(peak).toBe(2)
  })

  it('starts a waiting interactive task before background tasks queued earlier', async () => {
    const run = createLaneLimiter(1, { reserved: 0 })
    const started: string[] = []
    const first = gate()
    const task = (name: string, wait?: Promise<void>) => async () => {
      started.push(name)
      await wait
    }
    const all = [
      run('background', task('bg-running', first.done)),
      run('background', task('bg-1')),
      run('background', task('bg-2')),
      run('interactive', task('status'))
    ]
    await tick()
    expect(started).toEqual(['bg-running'])
    first.open()
    await Promise.all(all)
    expect(started).toEqual(['bg-running', 'status', 'bg-1', 'bg-2'])
  })

  it('keeps reserved slots for interactive work while background work fills the rest', async () => {
    const run = createLaneLimiter(4, { reserved: 1 })
    const bg = gate()
    let bgStarted = 0
    const background = Array.from({ length: 5 }, () =>
      run('background', async () => {
        bgStarted++
        await bg.done
      })
    )
    await tick()
    expect(bgStarted).toBe(3)
    let interactiveRan = false
    await run('interactive', async () => {
      interactiveRan = true
    })
    expect(interactiveRan).toBe(true)
    expect(bgStarted).toBe(3)
    bg.open()
    await Promise.all(background)
    expect(bgStarted).toBe(5)
  })
})

describe('runGit', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'git-runner-'))
    dirs.push(dir)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
    return dir
  }

  it('returns stdout of a git command', async () => {
    const dir = repo()
    expect((await runGit(dir, ['rev-parse', '--is-inside-work-tree'])).trim()).toBe('true')
  })

  it('never lets git prompt for credentials', async () => {
    const dir = repo()
    const out = await runGit(dir, ['-c', 'alias.promptenv=!echo "prompt=$GIT_TERMINAL_PROMPT"', 'promptenv'])
    expect(out.trim()).toBe('prompt=0')
  })

  it('kills a git that hangs past its timeout', async () => {
    const dir = repo()
    const t0 = Date.now()
    // hash-object --stdin waits for stdin, which the runner never closes: a stand-in for a hung git.
    await expect(runGit(dir, ['hash-object', '--stdin'], { timeoutMs: 300 })).rejects.toThrow()
    expect(Date.now() - t0).toBeLessThan(5_000)
  })

  it('has a longer default timeout for network commands', () => {
    expect(GIT_NETWORK_TIMEOUT_MS).toBeGreaterThan(GIT_TIMEOUT_MS)
  })

  it('returns stdout for an accepted non-zero exit code', async () => {
    const dir = repo()
    // `git diff --no-index` exits 1 when the files differ.
    execFileSync('sh', ['-c', 'printf "a\\n" > new.txt'], { cwd: dir })
    const out = await runGit(dir, ['diff', '--no-index', '--', '/dev/null', 'new.txt'], { okExitCodes: [1] })
    expect(out).toContain('+a')
    await expect(runGit(dir, ['diff', '--no-index', '--', '/dev/null', 'new.txt'])).rejects.toThrow()
  })
})
