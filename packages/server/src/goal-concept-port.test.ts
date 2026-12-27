import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChangeStructure, ConceptTouch } from '@sovereign/graphcoder-core'
import { createGraphcoderService } from '@sovereign/graphcoder-server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createConceptImpactPort, type ConceptImpactPortDeps } from './goal-concept-port.js'
import { createCodeIndexGraphSource, createSovereignGitPort } from './graphcoder.js'
import { createGitCli } from '@sovereign/git'

const SHA = 'a'.repeat(40)
const PARENT = 'b'.repeat(40)
const REPO = 'acme-labs/widget'

const touch = (id: string, page?: ConceptTouch['page']): ConceptTouch =>
  ({ id, page, parent: null, depth: 1, file: `mental-models/${id}.md`, symbols: {} }) as unknown as ConceptTouch
const structureWith = (pages?: ConceptTouch[]): ChangeStructure =>
  ({
    base: PARENT,
    head: SHA,
    ...(pages ? { concepts: { dir: 'mental-models', summary: '', pages } } : {})
  }) as unknown as ChangeStructure

function deps(over: Partial<ConceptImpactPortDeps> = {}) {
  const calls: Array<[string, string, string]> = []
  const d: ConceptImpactPortDeps = {
    change: () => ({ state: 'merged', extra: { mergeCommit: SHA, mergedAt: '2026-10-02T00:00:00Z' } }),
    checkouts: () => ['/work/widget'],
    git: {
      fetch: vi.fn(async () => undefined),
      resolve: vi.fn(async (_repo: string, ref: string) => (ref === `${SHA}^1` ? PARENT : null))
    },
    structureOf: vi.fn(async (repo, base, head) => {
      calls.push([repo, base, head])
      return structureWith([touch('auth', 'changed'), touch('auth/login', 'added'), touch('billing')])
    }),
    ...over
  }
  return { d, calls }
}

describe('the concept impact port for merged PRs', () => {
  it('asks for the range of the merge commit: its first parent to itself, and answers the pages that shifted', async () => {
    const { d, calls } = deps()
    const pages = await createConceptImpactPort(d).changedPages({ repo: REPO, number: 7 })
    expect(calls).toEqual([['/work/widget', PARENT, SHA]])
    expect(pages).toEqual(['auth', 'auth/login']) // `billing` has only code under it: no `page` set
  })

  it('fetches the merge commit by sha before it resolves the parent, never a branch or a pull ref', async () => {
    const { d } = deps()
    await createConceptImpactPort(d).changedPages({ repo: REPO, number: 7 })
    expect(d.git.fetch).toHaveBeenCalledWith('/work/widget', [SHA])
    const order = [
      (d.git.fetch as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
      (d.git.resolve as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!
    ]
    expect(order[0]).toBeLessThan(order[1]!)
  })

  it('says "known, nothing shifted" with [] when the structure has a concept tree and no page moved', async () => {
    const { d } = deps({ structureOf: async () => structureWith([touch('billing')]) })
    expect(await createConceptImpactPort(d).changedPages({ repo: REPO, number: 7 })).toEqual([])
    const none = deps({ structureOf: async () => structureWith([]) })
    expect(await createConceptImpactPort(none.d).changedPages({ repo: REPO, number: 7 })).toEqual([])
  })

  it('says "no data" (undefined) when the repo has no concept tree in the structure', async () => {
    const { d } = deps({ structureOf: async () => structureWith(undefined) })
    expect(await createConceptImpactPort(d).changedPages({ repo: REPO, number: 7 })).toBeUndefined()
  })

  it('leaves out the root page: it has no path a goal can name', async () => {
    const { d } = deps({ structureOf: async () => structureWith([touch('', 'changed'), touch('auth', 'removed')]) })
    expect(await createConceptImpactPort(d).changedPages({ repo: REPO, number: 7 })).toEqual(['auth'])
  })

  it.each([
    ['the Forge does not hold the PR', { change: () => undefined }],
    ['the PR is not merged', { change: () => ({ state: 'open', extra: { mergeCommit: SHA } }) }],
    ['the Forge holds no merge commit', { change: () => ({ state: 'merged', extra: { mergedAt: 'x' } }) }],
    ['the merge commit is not a full sha', { change: () => ({ state: 'merged', extra: { mergeCommit: '--help' } }) }],
    ['no checkout holds the repo', { checkouts: () => [] }]
  ] as Array<[string, Partial<ConceptImpactPortDeps>]>)('answers undefined when %s', async (_name, over) => {
    const { d } = deps(over)
    expect(await createConceptImpactPort(d).changedPages({ repo: REPO, number: 7 })).toBeUndefined()
    expect(d.structureOf).not.toHaveBeenCalled()
  })

  it('answers undefined when the commit has no parent, or the checkout cannot get the commit', async () => {
    const orphan = deps({ git: { fetch: async () => undefined, resolve: async () => null } })
    expect(await createConceptImpactPort(orphan.d).changedPages({ repo: REPO, number: 7 })).toBeUndefined()
    const gone = deps({
      git: {
        fetch: async () => {
          throw new Error('no remote has it')
        },
        resolve: async () => null
      }
    })
    expect(await createConceptImpactPort(gone.d).changedPages({ repo: REPO, number: 7 })).toBeUndefined()
    expect(orphan.d.structureOf).not.toHaveBeenCalled()
  })

  it('never throws into the job: a failed structure is undefined, and the next call tries again', async () => {
    const log = vi.fn()
    let fail = true
    const { d } = deps({
      log,
      structureOf: async () => {
        if (fail) throw new Error('index failed')
        return structureWith([touch('auth', 'changed')])
      }
    })
    const port = createConceptImpactPort(d)
    expect(await port.changedPages({ repo: REPO, number: 7 })).toBeUndefined()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('index failed'))
    fail = false
    expect(await port.changedPages({ repo: REPO, number: 7 })).toEqual(['auth'])
  })

  it('tries the next checkout when the first lacks the commit', async () => {
    const { d, calls } = deps({
      checkouts: () => ['/work/other', '/work/widget'],
      git: {
        fetch: async () => undefined,
        resolve: async (repo, ref) => (repo === '/work/widget' && ref === `${SHA}^1` ? PARENT : null)
      }
    })
    expect(await createConceptImpactPort(d).changedPages({ repo: REPO, number: 7 })).toEqual(['auth', 'auth/login'])
    expect(calls).toEqual([['/work/widget', PARENT, SHA]])
  })

  it('computes a PR once: a second ask for the same merge commit does not touch git or GraphCoder', async () => {
    const { d } = deps()
    const port = createConceptImpactPort(d)
    const [a, b] = await Promise.all([
      port.changedPages({ repo: REPO, number: 7 }),
      port.changedPages({ repo: REPO, number: 7 })
    ])
    await port.changedPages({ repo: REPO, number: 7 })
    expect(a).toEqual(b)
    expect(d.structureOf).toHaveBeenCalledTimes(1)
    expect(d.git.fetch).toHaveBeenCalledTimes(1)
  })
})

// ── A real git repo and a real GraphCoder service ─────────────────────────────────────────────────────────────

const hasCodegraph = spawnSync('codegraph', ['--version']).status === 0
let tmp: string | undefined
afterEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true })
  tmp = undefined
})
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=Alex', ...args], {
    cwd,
    encoding: 'utf-8'
  }).trim()

const root = (extra: string) => `# Shop

The shop takes **orders**.${extra}

**Why:** One process keeps the stock and the money in step.

**Parent:** none

## Parts
- [Orders](orders.md): what a customer buys.

<details><summary>Where in the code</summary>

- [src/](../src): all of it.

</details>
`
const ordersPage = (extra: string) => `# Orders

An **order** holds the items a customer buys.${extra}

**Why:** Orders stay open while the customer shops.

**Parent:** [Shop](README.md)

<details><summary>Where in the code</summary>

- [src/orders.ts](../src/orders.ts): orders.

</details>
`

describe.skipIf(!hasCodegraph)('on a real repo with a concept tree and the real GraphCoder service', () => {
  it('maps a squash merge to its pages, with the merge commit missing from the checkout until the port fetches it', async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-concepts-')))
    const origin = path.join(tmp, 'origin')
    const repo = path.join(tmp, 'work', 'widget')
    fs.mkdirSync(path.join(origin, 'mental-models'), { recursive: true })
    fs.mkdirSync(path.join(origin, 'src'))
    git(origin, 'init', '-q', '-b', 'main')
    fs.writeFileSync(path.join(origin, 'src', 'orders.ts'), 'export function place() { return 1 }\n')
    fs.writeFileSync(path.join(origin, 'mental-models', 'README.md'), root(''))
    fs.writeFileSync(path.join(origin, 'mental-models', 'orders.md'), ordersPage(''))
    git(origin, 'add', '-A')
    git(origin, 'commit', '-qm', 'first')
    // The user's checkout is a clone made before the merge.
    git(tmp, 'clone', '-q', origin, repo)
    // The merge: one squash commit on origin's main. It changes the Orders page and the code under it.
    fs.writeFileSync(path.join(origin, 'src', 'orders.ts'), 'export function place() { return 2 }\n')
    fs.writeFileSync(path.join(origin, 'mental-models', 'orders.md'), ordersPage(' It can be paid for later.'))
    git(origin, 'commit', '-qam', 'Pay later (#7)')
    const merge = git(origin, 'rev-parse', 'HEAD')
    const first = git(origin, 'rev-parse', 'HEAD^')
    execFileSync('codegraph', ['init', repo], { stdio: 'ignore' })
    // `uploadpack.allowAnySHA1InWant` stands in for GitHub, which serves a reachable sha on request.
    git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    expect(() => git(repo, 'cat-file', '-e', `${merge}^{commit}`)).toThrow()

    const dataDir = path.join(tmp, 'data')
    const gitPort = createSovereignGitPort(createGitCli({ lane: 'background' }), path.join(dataDir, 'checkouts'))
    const service = createGraphcoderService(
      {
        graph: createCodeIndexGraphSource({
          status: () => ({ enabled: true, roots: [{ root: repo, state: 'ok' }] })
        } as never),
        git: gitPort
      },
      { cacheDir: dataDir }
    )
    const port = createConceptImpactPort({
      change: () => ({ state: 'merged', extra: { mergeCommit: merge } }),
      checkouts: () => [repo],
      git: gitPort,
      structureOf: (p, b, h) => service.structureOf(p, b, h)
    })

    expect(await port.changedPages({ repo: 'acme-labs/widget', number: 7 })).toEqual(['orders'])
    // The range is the commit before the merge to the merge, and the structure is cached under it.
    expect(git(repo, 'rev-parse', `${merge}^`)).toBe(first)
    expect((await service.cachedStructure(repo, first, merge)).state).toBe('ready')
    // The fetch added objects only: no branch moved and no ref was added.
    expect(git(repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(first)
    expect(git(repo, 'rev-parse', 'main')).toBe(first)
    expect(git(repo, 'for-each-ref', '--format=%(refname)').split('\n').sort()).toEqual([
      'refs/heads/main',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main'
    ])
  }, 60_000)
})
