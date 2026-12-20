// Width and height of an image file from its header: PNG, JPEG and WebP. The
// image_generate tool needs them to give an edit the reference's aspect ratio.
// A file that is none of the three is not a usable reference.

import fs from 'node:fs'

export interface ImageSize {
  width: number
  height: number
  format: 'png' | 'jpeg' | 'webp'
}

/** Bytes read from the start of the file: enough for every header, and a JPEG's markers before its frame header in practice. */
const HEAD_BYTES = 256 * 1024

export function parseImageSize(buf: Buffer): ImageSize | null {
  return parsePng(buf) ?? parseWebp(buf) ?? parseJpeg(buf)
}

/** Read a file's size. Null when the file is not a PNG, JPEG or WebP with a readable header. */
export function readImageSize(file: string): ImageSize | null {
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(HEAD_BYTES)
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0)
    return parseImageSize(buf.subarray(0, n))
  } finally {
    fs.closeSync(fd)
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function parsePng(b: Buffer): ImageSize | null {
  if (b.length < 24 || !b.subarray(0, 8).equals(PNG_SIGNATURE) || b.toString('latin1', 12, 16) !== 'IHDR') return null
  const width = b.readUInt32BE(16)
  const height = b.readUInt32BE(20)
  return width > 0 && height > 0 ? { width, height, format: 'png' } : null
}

function parseWebp(b: Buffer): ImageSize | null {
  if (b.length < 30 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null
  const kind = b.toString('latin1', 12, 16)
  let width: number
  let height: number
  if (kind === 'VP8 ') {
    // Lossy: 3-byte frame tag, start code 9d 01 2a, then 14-bit sizes.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    width = b.readUInt16LE(26) & 0x3fff
    height = b.readUInt16LE(28) & 0x3fff
  } else if (kind === 'VP8L') {
    if (b[20] !== 0x2f) return null
    const bits = b.readUInt32LE(21)
    width = (bits & 0x3fff) + 1
    height = ((bits >> 14) & 0x3fff) + 1
  } else if (kind === 'VP8X') {
    width = b.readUIntLE(24, 3) + 1
    height = b.readUIntLE(27, 3) + 1
  } else return null
  return width > 0 && height > 0 ? { width, height, format: 'webp' } : null
}

function parseJpeg(b: Buffer): ImageSize | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) {
      i++
      continue
    }
    const marker = b[i + 1]
    if (marker === 0xff) {
      i++
      continue
    }
    // Standalone markers carry no length.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    const length = b.readUInt16BE(i + 2)
    // SOF0-SOF15 except DHT (c4), JPG (c8) and DAC (cc) hold the frame size.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = b.readUInt16BE(i + 5)
      const width = b.readUInt16BE(i + 7)
      return width > 0 && height > 0 ? { width, height, format: 'jpeg' } : null
    }
    if (length < 2) return null
    i += 2 + length
  }
  return null
}
