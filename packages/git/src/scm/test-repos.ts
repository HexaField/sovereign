// Real temp git repos for the scm tests (no git mocks).

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Alex',
  GIT_AUTHOR_EMAIL: 'alex@example.com',
  GIT_COMMITTER_NAME: 'Alex',
  GIT_COMMITTER_EMAIL: 'alex@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1'
}

/** Run git in `cwd`; returns trimmed stdout. */
export function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] })
    .toString()
    .trim()
}

/** Run git where a non-zero exit is expected (a conflicting merge). */
export function gTry(cwd: string, ...args: string[]): void {
  try {
    g(cwd, ...args)
  } catch {
    // expected
  }
}

export function tempDir(prefix = 'scm-test-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

export function write(dir: string, rel: string, content: string | Buffer): void {
  const p = path.join(dir, rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content)
}

/** A repo on `main` with one commit holding `a.txt`. */
export function initRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true })
  g(dir, 'init', '-q', '-b', 'main')
  g(dir, 'config', 'commit.gpgsign', 'false')
  write(dir, 'a.txt', 'one\ntwo\nthree\n')
  g(dir, 'add', '-A')
  g(dir, 'commit', '-q', '-m', 'init')
  return dir
}

export function commitAll(dir: string, msg: string): string {
  g(dir, 'add', '-A')
  g(dir, 'commit', '-q', '-m', msg)
  return g(dir, 'rev-parse', 'HEAD')
}
