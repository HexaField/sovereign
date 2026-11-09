import { describe, it, expect } from 'vitest'
import { encodeBinaryFrame } from './binary.js'

describe('Binary Frames', () => {
  it('encodes channel ID as 1-byte prefix', () => {
    const frame = encodeBinaryFrame(42, Buffer.from('hello'))
    expect(frame[0]).toBe(42)
    expect(frame.length).toBe(6)
  })

  it('preserves payload after the prefix byte', () => {
    const payload = Buffer.from([1, 2, 3, 4, 5])
    const frame = encodeBinaryFrame(1, payload)
    expect(Buffer.compare(frame.subarray(1), payload)).toBe(0)
  })

  it('handles empty payload', () => {
    const frame = encodeBinaryFrame(1, Buffer.alloc(0))
    expect(frame.length).toBe(1)
    expect(frame[0]).toBe(1)
  })

  it('handles max channel ID (255)', () => {
    const frame = encodeBinaryFrame(255, Buffer.from('x'))
    expect(frame[0]).toBe(255)
  })
})
