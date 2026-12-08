// The `graphcoder` command line. It reads codegraph indexes directly, with no
// Sovereign and no server, so it runs in CI and in a plain terminal. Exit
// codes: 0 done, 1 a check found problems, 2 error or bad usage.

import fs from 'node:fs'
import path from 'node:path'
import { hasCodegraphIndex, openCodegraphIndex } from '@sovereign/graphcoder-server/codegraph'
import { changeMap } from './change-map.js'

export interface CliIo {
  out(text: string): void
  err(text: string): void
  cwd: string
  /** All of standard input (`--body -`) */
  stdin(): Promise<string>
}

export const EXIT_OK = 0
export const EXIT_PROBLEMS = 1
export const EXIT_ERROR = 2

const USAGE = [
  'Usage: graphcoder <command> [options]',
  '',
  'Commands:',
  '  stats [path] [--json]   Node, edge and file counts of the checkout holding path (default: .)',
  '  change-map list --repo <dir> --base <ref> --head <ref> [--json]',
  '                          The units head changes since its merge base with base',
  '  change-map check --repo <dir> --base <ref> --head <ref> --body <file|-> [--json]',
  '                          Whether the change-map block of a PR description covers them (1: it does not)',
  '  help                    Show this help'
].join('\n')

/** The nearest directory at or above `start` that holds a CodeGraph index */
export function findIndexedRoot(start: string): string | null {
  let dir = path.resolve(start)
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) dir = path.dirname(dir)
  for (;;) {
    if (hasCodegraphIndex(dir)) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function stats(args: string[], io: CliIo): number {
  const json = args.includes('--json')
  const unknown = args.filter((a) => a.startsWith('-') && a !== '--json')
  const positional = args.filter((a) => !a.startsWith('-'))
  if (unknown.length > 0 || positional.length > 1) {
    io.err(`graphcoder stats: unexpected ${[...unknown, ...positional.slice(1)].join(' ')}\n\n${USAGE}`)
    return EXIT_ERROR
  }
  const target = path.resolve(io.cwd, positional[0] ?? '.')
  const root = findIndexedRoot(target)
  if (!root) {
    io.err(`graphcoder stats: no CodeGraph index at or above ${target} (run \`codegraph init\` in the checkout)`)
    return EXIT_ERROR
  }
  const handle = openCodegraphIndex(root)
  try {
    const s = handle.stats()
    if (json) {
      io.out(JSON.stringify({ path: root, ...s }, null, 2))
    } else {
      const kinds = Object.entries(s.nodesByKind)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([kind, n]) => `${kind} ${n}`)
        .join(', ')
      io.out(
        [
          root,
          `  nodes  ${s.nodeCount}`,
          `  edges  ${s.edgeCount}`,
          `  files  ${s.fileCount}`,
          `  kinds  ${kinds}`
        ].join('\n')
      )
    }
  } finally {
    handle.close()
  }
  return EXIT_OK
}

/** Runs one command; resolves to the exit code */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...args] = argv
  try {
    switch (command) {
      case 'stats':
        return stats(args, io)
      case 'change-map':
        return await changeMap(args, io, USAGE)
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.out(USAGE)
        return command === undefined ? EXIT_ERROR : EXIT_OK
      default:
        io.err(`graphcoder: unknown command ${command}\n\n${USAGE}`)
        return EXIT_ERROR
    }
  } catch (err) {
    io.err(`graphcoder ${command}: ${(err as Error).message}`)
    return EXIT_ERROR
  }
}
