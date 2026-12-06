// The systemd unit of a model server: the command line from the registry, the
// unit text, the memory drop-in, and reading a unit's command line back. The
// same shape `llama-swap` writes, so the two can be used side by side.

import path from 'node:path'
import type { Registry, RegistryModel } from './registry.js'

export interface ServerCommand {
  bin: string
  args: string[]
  env: Record<string, string>
}

const words = (flags: string): string[] => flags.split(/\s+/).filter(Boolean)

/** Drop `--name value` and `--name=value` for each of `names`. */
export function withoutFlags(args: string[], names: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i]!)) i++
    else if (!names.some((n) => args[i]!.startsWith(`${n}=`))) out.push(args[i]!)
  }
  return out
}

export function flagValue(args: string[], ...names: string[]): string | undefined {
  let found: string | undefined
  args.forEach((arg, i) => {
    if (names.includes(arg)) found = args[i + 1]
    else for (const n of names) if (arg.startsWith(`${n}=`)) found = arg.slice(n.length + 1)
  })
  return found
}

/**
 * The command that serves registry model `key` on `port`: the model's own
 * `server` block, else the registry's binary and flags. The port is the
 * server's, whatever the flags say.
 */
export function serverCommand(registry: Registry, key: string, model: RegistryModel, port: number): ServerCommand {
  const bin = model.server?.bin ?? registry.server_bin
  const flags = withoutFlags(words(model.server?.flags ?? registry.common_flags ?? ''), ['--port', '--model', '-m'])
  const args = [
    '--model',
    path.resolve(registry.models_dir, model.file),
    ...flags,
    ...(flags.includes('--host') ? [] : ['--host', '127.0.0.1']),
    '--port',
    String(port),
    // The name clients see; without one llama-server reports the file path.
    ...(flagValue(flags, '--alias', '-a') ? [] : ['--alias', key]),
    '--ctx-size',
    String(model.ctx_default),
    '--parallel',
    '1'
  ]
  const dir = path.dirname(bin)
  return { bin, args, env: { LD_LIBRARY_PATH: dir, ...model.server?.env } }
}

function oneLine(value: string): string {
  if (/[\r\n]/.test(value) || value.includes('\0'))
    throw new Error(`A unit file value cannot hold a line break: ${JSON.stringify(value)}`)
  return value
}

const quoted = (value: string): string =>
  /[\s"'\\;]/.test(value) ? `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : value

/** One ExecStart word: systemd expands `%` and `$`. */
const execWord = (value: string): string =>
  quoted(
    oneLine(value)
      .replace(/%/g, '%%')
      .replace(/\$/g, () => '$$')
  )

export function unitText(input: { description: string; command: ServerCommand; conflicts?: string[] }): string {
  const { command } = input
  const environment = Object.entries(command.env).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Bad environment variable name: ${JSON.stringify(k)}`)
    return `Environment=${quoted(oneLine(`${k}=${v}`).replace(/%/g, '%%'))}`
  })
  const args: string[] = []
  // A flag and its value share a line.
  for (let i = 0; i < command.args.length; i++) {
    const next = command.args[i + 1]
    const pair = command.args[i]!.startsWith('-') && next !== undefined && !next.startsWith('--')
    args.push(pair ? `${execWord(command.args[i]!)} ${execWord(command.args[++i]!)}` : execWord(command.args[i]!))
  }
  // No After=default.target: a unit ordered after this one and also WantedBy=default.target would loop.
  return [
    '[Unit]',
    `Description=${oneLine(input.description).replace(/%/g, '%%')}`,
    ...(input.conflicts?.length ? [`Conflicts=${input.conflicts.join(' ')}`] : []),
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${oneLine(path.dirname(command.bin)).replace(/%/g, '%%')}`,
    ...environment,
    `ExecStart=${[execWord(command.bin), ...args].join(' \\\n    ')}`,
    'Restart=on-failure',
    'RestartSec=5',
    'KillSignal=SIGINT',
    'TimeoutStopSec=10',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')
}

/** The drop-in that caps a server's memory (`<unit>.d/memory.conf`). */
export const memoryDropIn = (memoryMax: string): string =>
  `# Written by Sovereign: every model server runs with a memory cap and no swap.\n[Service]\nMemoryMax=${oneLine(memoryMax)}\nMemorySwapMax=0\n`

/** The words of a unit's (last) ExecStart, the binary first. */
export function execStartWords(unit: string): string[] {
  const joined = unit.replace(/\\\r?\n\s*/g, ' ')
  const line = [...joined.matchAll(/^ExecStart=(.*)$/gm)].pop()?.[1]
  if (!line) return []
  return [...line.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g)].map((m) =>
    (m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? m[3]!)).replace(/%%/g, '%').replace(/\$\$/g, '$')
  )
}
