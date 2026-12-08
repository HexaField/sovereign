import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_ERROR, EXIT_OK, EXIT_PROBLEMS, findIndexedRoot, runCli } from './cli.js'

const hasCodegraph = spawnSync('codegraph', ['--version']).status === 0
const here = path.dirname(fileURLToPath(import.meta.url))

let tmp: string | undefined
afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
  tmp = undefined
})

/** A two-file TypeScript checkout indexed by the codegraph CLI */
function indexedRepo(): string {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graphcoder-cli-')))
  const repo = path.join(tmp, 'app')
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function alpha(): number {\n  return 1\n}\n')
  fs.writeFileSync(
    path.join(repo, 'src', 'deep', 'b.ts'),
    "import { alpha } from '../a.js'\nexport const beta = () => alpha() + 1\n"
  )
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('codegraph', ['init', repo], { stdio: 'ignore' })
  return repo
}

function run(argv: string[], cwd: string, stdin = '') {
  const out: string[] = []
  const err: string[] = []
  const io = { out: (t: string) => out.push(t), err: (t: string) => err.push(t), cwd, stdin: async () => stdin }
  return runCli(argv, io).then((code) => ({ code, out: out.join('\n'), err: err.join('\n') }))
}

/** A repo with two commits: the second edits `alpha`, adds `Box.open` and a line of docs */
function changedRepo(): string {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graphcoder-cli-map-')))
  const repo = path.join(tmp, 'app')
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    fs.writeFileSync(path.join(repo, file), text)
  }
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Alex', '-c', 'user.email=alex@example.com', ...args], { cwd: repo })
  const commit = (message: string) => {
    git('add', '-A')
    git('commit', '-q', '--no-verify', '--no-gpg-sign', '-m', message)
  }
  write('src/a.ts', 'export function alpha(): number {\n  return 1\n}\nexport class Box {}\n')
  write('README.md', 'app\n')
  git('init', '-q')
  commit('base')
  git('tag', 'start')
  write('src/a.ts', 'export function alpha(): number {\n  return 2\n}\nexport class Box {\n  open(): void {}\n}\n')
  write('README.md', 'app\nmore\n')
  commit('head')
  return repo
}

const description = (block: string[]) =>
  [
    '#### Mental model shifts',
    '- Before: one. Now: two.',
    '#### Change map',
    '**1. All**',
    '- code',
    '- docs',
    '<!-- change-map v1',
    ...block,
    '-->'
  ].join('\n')

describe('graphcoder change-map', () => {
  const range = (repo: string) => ['--repo', repo, '--base', 'start', '--head', 'HEAD']
  const worktrees = (repo: string) =>
    execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf-8' }).trim().split('\n')

  it('lists the units of the change, as markdown and as JSON, and removes its worktree', async () => {
    const repo = changedRepo()
    const markdown = await run(['change-map', 'list', ...range(repo)], tmp!)
    expect(markdown.err).toBe('')
    expect(markdown.code).toBe(EXIT_OK)
    expect(markdown.out).toContain('## src/a.ts')
    expect(markdown.out).toContain('- `src/a.ts#alpha` — changed function, lines 1-3: `')
    const json = JSON.parse((await run(['change-map', 'list', ...range(repo), '--json'], tmp!)).out)
    expect(json.base).toMatch(/^[0-9a-f]{40}$/)
    expect(json.units.map((u: { id: string }) => u.id)).toEqual([
      'README.md',
      'src/a.ts#alpha',
      'src/a.ts#Box',
      'src/a.ts#Box.open'
    ])
    expect(worktrees(repo)).toHaveLength(1)
  })

  it('exits 0 when the block holds and 1 with the problems when it does not', async () => {
    const repo = changedRepo()
    fs.writeFileSync(path.join(tmp!, 'body.md'), description(['1.1: src/', '1.2: README.md']))
    const ok = await run(['change-map', 'check', ...range(repo), '--body', 'body.md'], tmp!)
    expect(ok).toEqual({ code: EXIT_OK, out: 'ok: each of the 4 units is in one change-map bullet', err: '' })

    const bad = description(['1.1: src/a.ts#Box', '1.2: README.md'])
    const res = await run(['change-map', 'check', ...range(repo), '--body', '-'], tmp!, bad)
    expect(res.code).toBe(EXIT_PROBLEMS)
    expect(res.out.split('\n')).toEqual([
      '2 problems:',
      '- Unit src/a.ts#alpha is in no change-map bullet.',
      '- Unit src/a.ts#Box.open is in no change-map bullet.'
    ])
    const json = await run(['change-map', 'check', ...range(repo), '--body', '-', '--json'], tmp!, bad)
    expect(json.code).toBe(EXIT_PROBLEMS)
    expect(JSON.parse(json.out)).toMatchObject({ ok: false, steps: { '1.1': ['src/a.ts#Box'], '1.2': ['README.md'] } })
  })

  it('exits 2 for bad arguments, an unknown ref and an unreadable body', async () => {
    const repo = changedRepo()
    for (const argv of [
      ['change-map'],
      ['change-map', 'frob', ...range(repo)],
      ['change-map', 'list', '--repo', repo, '--base', 'start'],
      ['change-map', 'list', ...range(repo), '--body', 'x.md'],
      ['change-map', 'list', ...range(repo), '--yaml'],
      ['change-map', 'list', 'extra', ...range(repo)],
      ['change-map', 'check', ...range(repo)],
      ['change-map', 'check', ...range(repo), '--body', 'missing.md'],
      ['change-map', 'list', '--repo', repo, '--base', 'nope', '--head', 'HEAD'],
      ['change-map', 'list', '--repo', repo, '--base=--all', '--head', 'HEAD']
    ]) {
      expect((await run(argv, tmp!)).code, argv.join(' ')).toBe(EXIT_ERROR)
    }
    expect(worktrees(repo)).toHaveLength(1)
  })
}, 60_000)

describe.skipIf(!hasCodegraph)('graphcoder stats', () => {
  it('prints the counts of the checkout holding the path, found by walking up', async () => {
    const repo = indexedRepo()
    const status = JSON.parse(execFileSync('codegraph', ['status', '-j', repo], { encoding: 'utf-8' }))
    const res = await run(['stats', 'src/deep'], repo)
    expect(res.code).toBe(EXIT_OK)
    expect(res.out.split('\n')).toEqual([
      repo,
      `  nodes  ${status.nodeCount}`,
      `  edges  ${status.edgeCount}`,
      `  files  ${status.fileCount}`,
      `  kinds  ${Object.entries(status.nodesByKind as Record<string, number>)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([k, n]) => `${k} ${n}`)
        .join(', ')}`
    ])
    expect(findIndexedRoot(path.join(repo, 'src', 'a.ts'))).toBe(repo)
  })

  it('prints JSON with --json, defaulting to the working directory', async () => {
    const repo = indexedRepo()
    const res = await run(['stats', '--json'], path.join(repo, 'src'))
    expect(res.code).toBe(EXIT_OK)
    expect(JSON.parse(res.out)).toMatchObject({ path: repo, fileCount: 2, nodesByKind: { function: 2 } }) // alpha, and the arrow function beta
  })

  it('runs as a process with exit codes 0 and 2', () => {
    const repo = indexedRepo()
    const tsx = path.resolve(here, '../../../node_modules/.bin/tsx')
    const bin = path.join(here, 'index.ts')
    const ok = spawnSync(tsx, [bin, 'stats', repo], { encoding: 'utf-8' })
    expect(ok.status).toBe(0)
    expect(ok.stdout).toContain('nodes')
    const missing = spawnSync(tsx, [bin, 'stats', tmp!], { encoding: 'utf-8' })
    expect(missing.status).toBe(2)
    expect(missing.stderr).toMatch(/no CodeGraph index/)
  })
})

describe('graphcoder usage errors', () => {
  it('exits 2 with no index, an unknown command, a bad option or no command', async () => {
    const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graphcoder-cli-empty-')))
    tmp = empty
    expect((await run(['stats'], empty)).code).toBe(EXIT_ERROR)
    expect((await run(['frobnicate'], empty)).err).toMatch(/unknown command frobnicate/)
    expect((await run(['frobnicate'], empty)).code).toBe(EXIT_ERROR)
    expect((await run(['stats', '--yaml'], empty)).code).toBe(EXIT_ERROR)
    expect((await run(['stats', 'a', 'b'], empty)).code).toBe(EXIT_ERROR)
    expect((await run([], empty)).code).toBe(EXIT_ERROR)
    const help = await run(['help'], empty)
    expect(help.code).toBe(EXIT_OK)
    expect(help.out).toMatch(/stats \[path\]/)
  })
})
