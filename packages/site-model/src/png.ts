// A PNG writer in plain code: `node:zlib` for the deflate stream and its CRC-32. Non-interlaced; 8 or 16 bits for each
// sample; one channel (grey), three (RGB) or four (RGBA). Rows are written with filter 0 (none): the images are flat
// colour and ids, which deflate well without a filter.

import { crc32, deflateSync } from 'node:zlib'

export interface PngInput {
  width: number
  height: number
  channels: 1 | 3 | 4
  bitDepth: 8 | 16
  /** Sample values row by row, channel by channel. `width × height × channels` of them. */
  samples: ArrayLike<number>
}

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const COLOUR_TYPE = { 1: 0, 3: 2, 4: 6 } as const

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length, 0)
  out.write(type, 4, 'latin1')
  body.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
  return out
}

export function encodePng(img: PngInput): Buffer {
  const { width, height, channels, bitDepth, samples } = img
  if (samples.length !== width * height * channels) {
    throw new Error(`PNG: ${samples.length} samples for ${width}×${height}×${channels}`)
  }
  const bytes = bitDepth / 8
  const stride = width * channels * bytes
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1)
    raw[row] = 0
    const from = y * width * channels
    if (bytes === 1) for (let i = 0; i < width * channels; i++) raw[row + 1 + i] = samples[from + i]!
    else for (let i = 0; i < width * channels; i++) raw.writeUInt16BE(samples[from + i]!, row + 1 + i * 2)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = bitDepth
  header[9] = COLOUR_TYPE[channels]
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}
