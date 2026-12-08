// Test fixtures: real files in a temporary directory, a systemctl that keeps
// unit states in memory, and llama-server's HTTP answers for the running ones.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { LocalModelsConfig } from '@sovereign/config'
import type { Systemd, UnitState } from './systemd.js'
import { execStartWords, flagValue } from './unit.js'
import { GIB } from './rules.js'

/** A GGUF header: llama shape with `layers`, 8 heads, 2 KV heads, 1024 wide (1024 KV bytes per token per layer). */
export function ggufHeader(layers: number): Buffer {
  const u32 = (n: number) => {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(n)
    return b
  }
  const u64 = (n: number) => {
    const b = Buffer.alloc(8)
    b.writeBigUInt64LE(BigInt(n))
    return b
  }
  const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])
  const text = (key: string, value: string) => Buffer.concat([str(key), u32(8), str(value)])
  const num = (key: string, value: number) => Buffer.concat([str(key), u32(4), u32(value)])
  const entries = [
    text('general.architecture', 'llama'),
    num('llama.block_count', layers),
    num('llama.embedding_length', 1024),
    num('llama.attention.head_count', 8),
    num('llama.attention.head_count_kv', 2),
    // The tokenizer comes last and is never read.
    Buffer.concat([str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(2), str('a'), str('b')])
  ]
  return Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(entries.length), ...entries])
}

/** A sparse GGUF of `sizeBytes`. */
export function writeGguf(file: string, sizeBytes: number, layers = 4): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const header = ggufHeader(layers)
  fs.writeFileSync(file, header)
  fs.truncateSync(file, Math.max(sizeBytes, header.length))
}

export function fixture(sizes: Record<string, number> = { small: 2 * GIB, coder: 5 * GIB, voice: 4 * GIB }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-models-'))
  const modelsDir = path.join(root, 'models')
  const unitDir = path.join(root, 'units')
  const bin = path.join(root, 'llama', 'llama-server')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  fs.mkdirSync(unitDir, { recursive: true })
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
  for (const [name, size] of Object.entries(sizes)) writeGguf(path.join(modelsDir, `${name}.gguf`), size)
  const registryFile = path.join(root, 'models.json')
  fs.writeFileSync(
    registryFile,
    JSON.stringify({
      models_dir: modelsDir,
      server_bin: bin,
      common_flags: '--host 127.0.0.1 --port 9999 -ngl 99',
      active: 'small',
      models: Object.fromEntries(
        Object.keys(sizes).map((name) => [name, { file: `${name}.gguf`, label: `${name} label`, ctx_default: 4096 }])
      )
    }),
    { mode: 0o600 }
  )
  const config: LocalModelsConfig = {
    registry: registryFile,
    servers: [
      { id: 'main', label: 'Main', port: 19001, unit: 'main.service', memoryMax: '8G', conflicts: ['other.service'] },
      { id: 'voice', label: 'Voice', port: 19002, unit: 'voice.service', protected: true }
    ],
    rules: {
      sizeFactor: 1.5,
      keepRamFreeGiB: 40,
      gttHeadroomGiB: 3,
      gttReserveGiB: 4,
      bigModelGiB: 10,
      soloModelGiB: 50
    },
    loadTimeoutSec: 5
  }
  return { root, modelsDir, unitDir, bin, registryFile, config }
}

interface FakeUnit extends Partial<UnitState> {
  active: string
}

export function fakeSystemd(unitDir: string, states: Record<string, FakeUnit> = {}) {
  const calls: string[] = []
  const units = new Map<string, FakeUnit>(Object.entries(states))
  /** Units whose process dies right after it starts, by the model file they are given. */
  const crashes = new Set<string>()
  const unitText = (unit: string): string | undefined => {
    const file = path.join(unitDir, unit)
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined
  }
  const modelOf = (unit: string) => flagValue(execStartWords(unitText(unit) ?? ''), '--model')
  const run = (unit: string) => {
    const model = modelOf(unit) ?? ''
    const dies = [...crashes].some((c) => model.endsWith(c))
    units.set(unit, dies ? { active: 'activating', sub: 'auto-restart' } : { active: 'active', sub: 'running' })
  }
  const systemd: Systemd = {
    async show(unit) {
      const state = units.get(unit)
      return {
        loaded: unitText(unit) !== undefined,
        active: state?.active ?? 'inactive',
        sub: state?.sub ?? 'dead',
        pid: state?.active === 'active' ? 4242 : 0,
        memoryBytes: state?.active === 'active' ? GIB : null,
        memoryMaxBytes: state?.memoryMaxBytes ?? null,
        restarts: 0
      }
    },
    daemonReload: async () => void calls.push('daemon-reload'),
    start: async (unit) => {
      calls.push(`start ${unit}`)
      run(unit)
    },
    stop: async (unit) => {
      calls.push(`stop ${unit}`)
      units.set(unit, { active: 'inactive' })
    },
    restart: async (unit) => {
      calls.push(`restart ${unit}`)
      run(unit)
    },
    resetFailed: async (unit) => void calls.push(`reset-failed ${unit}`)
  }
  /** llama-server's answers, for the port of each running unit. */
  const fetchFor = (ports: Record<number, string>, busy: number[] = []) =>
    (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const unit = ports[Number(url.port)]
      if (!unit || units.get(unit)?.active !== 'active' || units.get(unit)?.sub !== 'running')
        throw new Error('connection refused')
      const model = modelOf(unit)
      const body: Record<string, unknown> = {
        '/health': { status: 'ok' },
        '/v1/models': { data: [{ id: path.basename(model ?? 'unknown') }] },
        '/props': { model_path: model },
        '/slots': [{ is_processing: busy.includes(Number(url.port)) }]
      }
      return new Response(JSON.stringify(body[url.pathname]), { status: url.pathname in body ? 200 : 404 })
    }) as typeof fetch
  return { systemd, calls, units, crashes, fetchFor }
}
