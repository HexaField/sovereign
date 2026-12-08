// `systemctl --user` behind a small interface, so tests can fake it.

import { execFile } from 'node:child_process'

export interface UnitState {
  /** The unit file exists. */
  loaded: boolean
  active: string
  sub: string
  pid: number
  /** The unit's cgroup memory; null when it does not run. */
  memoryBytes: number | null
  /** Null when the unit has no cap. */
  memoryMaxBytes: number | null
  /** Automatic restarts since it was last started by hand. */
  restarts: number
}

export interface Systemd {
  show(unit: string): Promise<UnitState>
  daemonReload(): Promise<void>
  start(unit: string): Promise<void>
  stop(unit: string): Promise<void>
  restart(unit: string): Promise<void>
  resetFailed(unit: string): Promise<void>
}

export type RunSystemctl = (args: string[]) => Promise<string>

const runSystemctl: RunSystemctl = (args) =>
  new Promise((resolve, reject) => {
    execFile('systemctl', ['--user', ...args], { timeout: 90_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim() || err.message))
      else resolve(stdout)
    })
  })

const PROPERTIES = 'LoadState,ActiveState,SubState,MainPID,MemoryCurrent,MemoryMax,NRestarts'

export function createSystemd(run: RunSystemctl = runSystemctl): Systemd {
  const verb = (name: string) => async (unit: string) => void (await run([name, unit]))
  return {
    async show(unit) {
      const out = await run(['show', unit, '-p', PROPERTIES])
      const props = new Map(out.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
      // `[not set]` and `infinity` are not numbers.
      const bytes = (name: string) => (/^\d+$/.test(props.get(name) ?? '') ? Number(props.get(name)) : null)
      return {
        loaded: props.get('LoadState') === 'loaded',
        active: props.get('ActiveState') ?? 'inactive',
        sub: props.get('SubState') ?? '',
        pid: Number(props.get('MainPID') ?? 0),
        memoryBytes: bytes('MemoryCurrent'),
        memoryMaxBytes: bytes('MemoryMax'),
        restarts: Number(props.get('NRestarts') ?? 0)
      }
    },
    daemonReload: async () => void (await run(['daemon-reload'])),
    start: verb('start'),
    stop: verb('stop'),
    restart: verb('restart'),
    resetFailed: async (unit) => void (await run(['reset-failed', unit]).catch(() => ''))
  }
}
