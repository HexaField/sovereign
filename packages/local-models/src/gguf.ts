// What a GGUF file says about its size in memory: the file bytes (all shards)
// and the KV cache its header implies for a context length.

import fs from 'node:fs'
import path from 'node:path'

export interface GgufInfo {
  arch?: string
  /** Bytes of KV cache per context token (f16 keys and values); undefined when the header does not say. */
  kvBytesPerToken?: number
}

/** Used when a header does not give the KV shape: on the high side for the models served here. */
const FALLBACK_KV_BYTES_PER_TOKEN = 128 * 1024

export const kvCacheBytes = (info: GgufInfo, ctx: number): number =>
  ctx * (info.kvBytesPerToken ?? FALLBACK_KV_BYTES_PER_TOKEN)

const SHARD = /-00001-of-(\d{5})\.gguf$/i

/** The bytes of the model `file` names: a split model's shards together. */
export function modelFileBytes(file: string): number {
  const shards = SHARD.exec(file)
  if (!shards) return fs.statSync(file).size
  let total = 0
  for (let i = 1; i <= Number(shards[1]); i++)
    total += fs.statSync(file.replace(SHARD, `-${String(i).padStart(5, '0')}-of-${shards[1]}.gguf`)).size
  return total
}

/** Byte width of each fixed-size GGUF value type. */
const WIDTH: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }
const STRING = 8
const ARRAY = 9

function reader(fd: number) {
  const chunk = Buffer.alloc(64 * 1024)
  let start = 0
  let length = 0
  let position = 0
  const bytes = (n: number): Buffer => {
    if (n > chunk.length) throw new Error('value too long')
    if (position < start || position + n > start + length) {
      start = position
      length = fs.readSync(fd, chunk, 0, chunk.length, start)
      if (length < n) throw new Error('unexpected end of file')
    }
    const out = chunk.subarray(position - start, position - start + n)
    position += n
    return out
  }
  const u32 = () => bytes(4).readUInt32LE()
  const u64 = () => Number(bytes(8).readBigUInt64LE())
  const skip = (n: number) => void (position += n)
  const string = () => bytes(u64()).toString('utf8')
  const value = (type: number): unknown => {
    if (type === STRING) return string()
    if (type === ARRAY) {
      const of = u32()
      const count = u64()
      // Only short number lists matter here (heads per layer).
      if (of !== STRING && of !== ARRAY && count <= 4096) return Array.from({ length: count }, () => value(of))
      if (of === STRING) for (let i = 0; i < count; i++) skip(u64())
      else if (WIDTH[of]) skip(count * WIDTH[of]!)
      else throw new Error('nested array')
      return undefined
    }
    const raw = bytes(WIDTH[type] ?? Number.NaN)
    if (type === 4) return raw.readUInt32LE()
    if (type === 5) return raw.readInt32LE()
    if (type === 10) return Number(raw.readBigUInt64LE())
    if (type === 11) return Number(raw.readBigInt64LE())
    return type === 0 ? raw.readUInt8() : undefined
  }
  return { bytes, u32, u64, string, value }
}

function readHeader(file: string): GgufInfo {
  const fd = fs.openSync(file, 'r')
  try {
    const r = reader(fd)
    if (r.bytes(4).toString('latin1') !== 'GGUF') return {}
    if (r.u32() < 2) return {}
    r.u64() // tensor count
    const count = r.u64()
    const meta = new Map<string, unknown>()
    for (let i = 0; i < count; i++) {
      const key = r.string()
      // The model's shape comes before the tokenizer, which is large.
      if (key.startsWith('tokenizer.')) break
      meta.set(key, r.value(r.u32()))
    }
    const arch = meta.get('general.architecture')
    if (typeof arch !== 'string') return {}
    const num = (key: string): number | undefined => {
      const v = meta.get(`${arch}.${key}`)
      return typeof v === 'number' && v > 0 ? v : undefined
    }
    const layers = num('block_count')
    const heads = num('attention.head_count')
    const embedding = num('embedding_length')
    if (!layers) return { arch }
    const kvHeads = meta.get(`${arch}.attention.head_count_kv`)
    const headsOverLayers = Array.isArray(kvHeads)
      ? kvHeads.reduce((sum: number, n) => sum + (Number(n) || 0), 0)
      : layers * (num('attention.head_count_kv') ?? heads ?? 0)
    const perHead = heads && embedding ? embedding / heads : undefined
    const keyLength = num('attention.key_length') ?? perHead
    const valueLength = num('attention.value_length') ?? perHead
    if (!headsOverLayers || !keyLength || !valueLength) return { arch }
    return { arch, kvBytesPerToken: headsOverLayers * (keyLength + valueLength) * 2 }
  } catch {
    return {}
  } finally {
    fs.closeSync(fd)
  }
}

const cache = new Map<string, GgufInfo>()

/** The header of `file`, read once per file version. */
export function ggufInfo(file: string): GgufInfo {
  const stat = fs.statSync(file)
  const key = `${path.resolve(file)}:${stat.size}:${stat.mtimeMs}`
  let info = cache.get(key)
  if (!info) cache.set(key, (info = readHeader(file)))
  return info
}
