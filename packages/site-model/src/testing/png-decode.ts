// A PNG reader for the tests: it reads what `encodePng` writes, and any non-interlaced 8 or 16-bit grey, RGB or RGBA
// file with the five row filters. The engine has no use for it, so it lives with the test helpers.

import { inflateSync } from 'node:zlib'

export interface DecodedPng {
  width: number
  height: number
  channels: 1 | 2 | 3 | 4
  bitDepth: 8 | 16
  /** Sample values, row by row, channel by channel. */
  samples: Uint16Array
}

export function decodePng(file: Uint8Array): DecodedPng {
  const buf = Buffer.from(file)
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('not a PNG file')
  let at = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colour = 0
  const idat: Buffer[] = []
  while (at < buf.length) {
    const len = buf.readUInt32BE(at)
    const type = buf.toString('latin1', at + 4, at + 8)
    const body = buf.subarray(at + 8, at + 8 + len)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      bitDepth = body[8]!
      colour = body[9]!
      if (body[12] !== 0) throw new Error('interlaced PNG')
    } else if (type === 'IDAT') idat.push(body)
    at += 12 + len
  }
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, 1 | 2 | 3 | 4>)[colour]
  if (!channels || (bitDepth !== 8 && bitDepth !== 16)) throw new Error(`PNG colour type ${colour}, depth ${bitDepth}`)
  const bpp = channels * (bitDepth / 8)
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const out = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!
    for (let i = 0; i < stride; i++) {
      const x = raw[y * (stride + 1) + 1 + i]!
      const a = i >= bpp ? out[y * stride + i - bpp]! : 0
      const b = y > 0 ? out[(y - 1) * stride + i]! : 0
      const c = i >= bpp && y > 0 ? out[(y - 1) * stride + i - bpp]! : 0
      let v: number
      if (filter === 0) v = x
      else if (filter === 1) v = x + a
      else if (filter === 2) v = x + b
      else if (filter === 3) v = x + ((a + b) >> 1)
      else {
        const p = a + b - c
        const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)]
        v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
      }
      out[y * stride + i] = v & 255
    }
  }
  const samples = new Uint16Array(width * height * channels)
  for (let i = 0; i < samples.length; i++) samples[i] = bitDepth === 8 ? out[i]! : out.readUInt16BE(i * 2)
  return { width, height, channels, bitDepth: bitDepth as 8 | 16, samples }
}
