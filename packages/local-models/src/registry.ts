// The llama.cpp model registry (`models.json`, shared with `llama-swap`): read
// it, find GGUF files it does not name yet, add one, mark the active one.
// The file is the record; nothing is kept in memory.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ggufInfo, modelFileBytes } from './gguf.js'
import { withoutFlags } from './unit.js'

export interface RegistryModel {
  file: string
  label: string
  arch?: string
  size_gib?: number
  ctx_default: number
  notes?: string
  server?: { bin: string; flags: string; env?: Record<string, string> }
  [extra: string]: unknown
}

export interface Registry {
  models_dir: string
  server_bin: string
  common_flags?: string
  active?: string
  models: Record<string, RegistryModel>
  [extra: string]: unknown
}

export class RegistryError extends Error {}

export const expandHome = (file: string): string =>
  file === '~' || file.startsWith('~/') ? path.join(os.homedir(), file.slice(1)) : file

/** The registry as written in the file. */
function readRaw(file: string): Registry {
  let raw: Registry
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Registry
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT'
    throw new RegistryError(missing ? 'No model list found.' : 'The model list cannot be read.')
  }
  if (!raw || typeof raw.models !== 'object' || typeof raw.models_dir !== 'string')
    throw new RegistryError('The model list needs "models" and "models_dir".')
  return raw
}

function withPaths(raw: Registry): Registry {
  return {
    ...raw,
    models_dir: expandHome(raw.models_dir),
    server_bin: expandHome(raw.server_bin ?? ''),
    models: Object.fromEntries(
      Object.entries(raw.models).map(([key, m]) => [
        key,
        m.server ? { ...m, server: { ...m.server, bin: expandHome(m.server.bin) } } : m
      ])
    )
  }
}

/** The registry with `~` expanded in its paths. */
export const readRegistry = (file: string): Registry => withPaths(readRaw(file))

/** Write beside the file, then rename over it, keeping its permissions. */
function writeRegistry(file: string, registry: Registry): void {
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600
  const next = `${file}.${process.pid}.tmp`
  fs.writeFileSync(next, JSON.stringify(registry, null, 2) + '\n', { mode })
  fs.chmodSync(next, mode)
  fs.renameSync(next, file)
}

export function setActiveModel(file: string, key: string): void {
  writeRegistry(file, { ...readRaw(file), active: key })
}

/** GGUF files under `models_dir` that no registry entry names. Later shards and vision projectors are not models. */
export function unregisteredFiles(registry: Registry): Array<{ file: string; sizeBytes: number }> {
  const known = new Set(Object.values(registry.models).map((m) => path.resolve(registry.models_dir, m.file)))
  const out: Array<{ file: string; sizeBytes: number }> = []
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < 4 && !entry.name.startsWith('.')) walk(full, depth + 1)
        continue
      }
      if (!/\.gguf$/i.test(entry.name) || /mmproj/i.test(entry.name)) continue
      if (/-\d{5}-of-\d{5}\.gguf$/i.test(entry.name) && !/-00001-of-/.test(entry.name)) continue
      if (known.has(full)) continue
      try {
        out.push({ file: path.relative(registry.models_dir, full), sizeBytes: modelFileBytes(full) })
      } catch {
        // A download in progress, or a missing shard.
      }
    }
  }
  walk(registry.models_dir, 0)
  return out.sort((a, b) => a.file.localeCompare(b.file))
}

export interface NewModel {
  key: string
  /** Relative to `models_dir`. */
  file: string
  label: string
  ctx: number
  /** An entry whose build and flags the new one copies; unset: the registry's defaults. */
  basedOn?: string
}

export function addModel(registryFile: string, input: NewModel): RegistryModel {
  // Written back as the file has it, so its paths stay as the user wrote them.
  const raw = readRaw(registryFile)
  const registry = withPaths(raw)
  const { key, label, ctx, basedOn } = input
  if (typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key))
    throw new RegistryError('The short name takes letters, numbers, dots and dashes.')
  if (Object.prototype.hasOwnProperty.call(registry.models, key))
    throw new RegistryError(`"${key}" is already in the list.`)
  if (typeof label !== 'string' || !label.trim() || /[\r\n]/.test(label) || label.includes('\0'))
    throw new RegistryError('Add a name.')
  if (!Number.isInteger(ctx) || ctx < 256 || ctx > 4_000_000)
    throw new RegistryError('Context length must be a whole number, 256 or more.')
  // Only a file the list offers: that keeps the path inside the models folder.
  const found = unregisteredFiles(registry).find((f) => f.file === input.file)
  if (!found) throw new RegistryError('Choose a model file that is not in the list yet.')
  const base = basedOn ? raw.models[basedOn] : undefined
  if (basedOn && !base) throw new RegistryError(`"${basedOn}" is not in the list.`)
  const model: RegistryModel = {
    file: found.file,
    label: label.trim(),
    arch: ggufInfo(path.join(registry.models_dir, found.file)).arch ?? 'unknown',
    size_gib: Math.round((found.sizeBytes / 1024 ** 3) * 100) / 100,
    ctx_default: ctx,
    notes: 'Added in Sovereign.',
    ...(base?.server
      ? {
          server: {
            ...base.server,
            // The base model's name must not follow it to another model.
            flags: withoutFlags(base.server.flags.split(/\s+/).filter(Boolean), ['--alias', '-a']).join(' ')
          }
        }
      : {})
  }
  writeRegistry(registryFile, { ...raw, models: { ...raw.models, [key]: model } })
  return model
}
