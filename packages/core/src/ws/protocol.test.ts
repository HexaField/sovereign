import { describe, it, expect } from 'vitest'
import { isWsMessage } from './protocol.js'

describe('WS Protocol', () => {
  describe('isWsMessage', () => {
    it('returns true for valid message with type field', () => {
      expect(isWsMessage({ type: 'ping' })).toBe(true)
    })
    it('returns false for null', () => {
      expect(isWsMessage(null)).toBe(false)
    })
    it('returns false for object without type', () => {
      expect(isWsMessage({ data: 'hello' })).toBe(false)
    })
    it('returns false for non-object', () => {
      expect(isWsMessage('string')).toBe(false)
      expect(isWsMessage(42)).toBe(false)
    })
  })
})
