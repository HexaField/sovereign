import { crc32 } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { encodePng } from './png.js'
import { decodePng } from './testing/png-decode.js'

describe('PNG writer', () => {
  it('writes the signature and chunks with correct lengths and CRCs', () => {
    const file = encodePng({ width: 3, height: 2, channels: 3, bitDepth: 8, samples: new Uint8Array(18).fill(7) })
    expect(file.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    let at = 8
    const types: string[] = []
    while (at < file.length) {
      const len = file.readUInt32BE(at)
      const body = file.subarray(at + 4, at + 8 + len)
      expect(file.readUInt32BE(at + 8 + len)).toBe(crc32(body))
      types.push(body.toString('latin1', 0, 4))
      at += 12 + len
    }
    expect(types).toEqual(['IHDR', 'IDAT', 'IEND'])
    expect(at).toBe(file.length)
  })

  it('round-trips 8-bit grey, RGB and RGBA', () => {
    for (const channels of [1, 3, 4] as const) {
      const samples = Uint8Array.from({ length: 5 * 4 * channels }, (_, i) => (i * 37) & 255)
      const back = decodePng(encodePng({ width: 5, height: 4, channels, bitDepth: 8, samples }))
      expect([back.width, back.height, back.channels, back.bitDepth]).toEqual([5, 4, channels, 8])
      expect(Array.from(back.samples)).toEqual(Array.from(samples))
    }
  })

  it('round-trips 16-bit grey, keeping values above 255', () => {
    const samples = Uint16Array.from([0, 1, 255, 256, 40000, 65535])
    const back = decodePng(encodePng({ width: 3, height: 2, channels: 1, bitDepth: 16, samples }))
    expect(back.bitDepth).toBe(16)
    expect(Array.from(back.samples)).toEqual(Array.from(samples))
  })

  it('refuses a sample count that does not match the size', () => {
    expect(() => encodePng({ width: 2, height: 2, channels: 1, bitDepth: 8, samples: new Uint8Array(3) })).toThrow(
      /samples/
    )
  })
})
