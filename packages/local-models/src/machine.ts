// What the machine has: RAM (/proc/meminfo) and GPU-addressable system memory
// (GTT, from amdgpu's sysfs), plus the GTT one process holds.

import fs from 'node:fs'
import path from 'node:path'
import type { MachineMemory } from '@sovereign/core/local-models'

export type { MachineMemory }

const read = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

export function readMachineMemory(roots: { proc?: string; drm?: string } = {}): MachineMemory {
  const meminfo = read(path.join(roots.proc ?? '/proc', 'meminfo')) ?? ''
  const kb = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(meminfo)?.[1] ?? 0) * 1024
  const memory: MachineMemory = { ramTotal: kb('MemTotal'), ramAvailable: kb('MemAvailable') }
  const drm = roots.drm ?? '/sys/class/drm'
  let cards: string[] = []
  try {
    cards = fs.readdirSync(drm).filter((n) => /^card\d+$/.test(n))
  } catch {
    // No GPU: RAM is all there is to check.
  }
  for (const card of cards.sort()) {
    const total = Number(read(path.join(drm, card, 'device', 'mem_info_gtt_total')))
    const used = Number(read(path.join(drm, card, 'device', 'mem_info_gtt_used')))
    if (total > 0 && Number.isFinite(used)) return { ...memory, gttTotal: total, gttFree: total - used }
  }
  return memory
}

/** The GTT a process holds, from its DRM file descriptors (each GPU client counted once). */
export function processGttBytes(pid: number, proc = '/proc'): number {
  if (!pid) return 0
  const dir = path.join(proc, String(pid), 'fdinfo')
  const clients = new Map<string, number>()
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of names) {
    const info = read(path.join(dir, name))
    const client = info && /^drm-client-id:\s+(\d+)/m.exec(info)?.[1]
    const kib = info && /^drm-memory-gtt:\s+(\d+) KiB/m.exec(info)?.[1]
    if (client && kib) clients.set(client, Number(kib) * 1024)
  }
  return [...clients.values()].reduce((a, b) => a + b, 0)
}
