// `graphcoder change-map list|check`: the changed units of a pull request, and
// whether the change-map block of its description covers them. Both sides are
// indexed fresh, in one scratch worktree under the OS temp dir.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import {
  changeUnits,
  checkChangeMap,
  parseChangeMapBody,
  parseUnifiedDiff,
  type ChangeUnit,
  type ChangeUnitsSide
} from '@sovereign/graphcoder-core'
import {
  createCodegraphIndexer,
  createNodeRepoFiles,
  openCodegraphIndex,
  readTestFiles,
  takeSnapshot
} from '@sovereign/graphcoder-server'
import type { CliIo } from './cli.js'

const exec = promisify(execFile)

/** git in `cwd`, with the repo's hooks off: a scratch checkout must not run them */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, maxBuffer: 1 << 29 })
  return stdout
}

async function commitOf(repo: string, ref: string): Promise<string> {
  try {
    return (await git(repo, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)).trim()
  } catch {
    throw new Error(`no commit ${ref} in ${repo}`)
  }
}

/** The units head changes since its merge base with base */
async function unitsOfChange(repo: string, base: string, head: string) {
  const headSha = await commitOf(repo, head)
  const baseSha = await commitOf(repo, base)
  const mergeBase = await git(repo, 'merge-base', baseSha, headSha).then(
    (out) => out.trim(),
    () => {
      throw new Error(`${base} and ${head} share no commit`)
    }
  )
  // The user's diff config must not change the prefixes the parser reads
  const diff = [
    'diff',
    '-U0',
    '-M',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/'
  ]
  const files = parseUnifiedDiff(await git(repo, ...diff, mergeBase, headSha))

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'graphcoder-change-map-'))
  const checkout = path.join(scratch, 'checkout')
  const indexer = createCodegraphIndexer()
  const side = async (): Promise<ChangeUnitsSide> => {
    await indexer.index(checkout)
    const snapshot = takeSnapshot(openCodegraphIndex(checkout))
    const { testRanges } = await readTestFiles(createNodeRepoFiles(checkout), snapshot.nodes)
    return { snapshot, testRanges }
  }
  try {
    await git(repo, 'worktree', 'add', '--quiet', '--detach', checkout, mergeBase)
    const baseSide = await side()
    await git(checkout, 'checkout', '--quiet', '--detach', '--force', headSha)
    const headSide = await side()
    return { base: mergeBase, head: headSha, units: changeUnits({ base: baseSide, head: headSide, files }) }
  } finally {
    if (fs.existsSync(checkout)) await git(repo, 'worktree', 'remove', '--force', checkout)
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

function describeUnit(u: ChangeUnit): string {
  const what =
    u.kind === 'file'
      ? 'changed lines outside the changed symbols'
      : `${u.status} ${u.symbolKind}, lines ${u.line}-${u.endLine}`
  const signature = u.signature ? `: \`${u.signature.replace(/\s+/g, ' ')}\`` : ''
  return `- \`${u.id}\` — ${what}${u.test ? ', test' : ''}${signature}`
}

function unitsMarkdown(base: string, head: string, units: ChangeUnit[]): string {
  const paths = [...new Set(units.map((u) => u.path))]
  return [
    `# Change units ${base.slice(0, 9)}..${head.slice(0, 9)}`,
    '',
    `${units.length} units in ${paths.length} files.`,
    ...paths.flatMap((p) => ['', `## ${p}`, '', ...units.filter((u) => u.path === p).map(describeUnit)])
  ].join('\n')
}

/** Runs `change-map`; `usage` is the CLI's help, printed with a bad command line. Resolves to the exit code */
export async function changeMap(args: string[], io: CliIo, usage: string): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      body: { type: 'string' },
      json: { type: 'boolean' }
    }
  })
  const [action, ...extra] = positionals
  const { repo, base, head, body, json } = values
  const isCheck = action === 'check'
  if ((!isCheck && action !== 'list') || extra.length > 0 || !repo || !base || !head || isCheck !== !!body) {
    io.err(`graphcoder change-map: bad arguments\n\n${usage}`)
    return 2
  }
  // Read before indexing: a wrong path fails at once
  const description =
    body === undefined ? '' : body === '-' ? await io.stdin() : fs.readFileSync(path.resolve(io.cwd, body), 'utf-8')
  const change = await unitsOfChange(path.resolve(io.cwd, repo), base, head)

  if (!isCheck) {
    io.out(json ? JSON.stringify(change, null, 2) : unitsMarkdown(change.base, change.head, change.units))
    return 0
  }
  const result = checkChangeMap(change.units, parseChangeMapBody(description))
  if (json) io.out(JSON.stringify({ base: change.base, head: change.head, ...result }, null, 2))
  else if (result.ok) io.out(`ok: each of the ${change.units.length} units is in one change-map bullet`)
  else io.out([`${result.problems.length} problems:`, ...result.problems.map((p) => `- ${p}`)].join('\n'))
  return result.ok ? 0 : 1
}
