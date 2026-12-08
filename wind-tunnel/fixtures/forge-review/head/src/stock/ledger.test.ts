import { describe, expect, it } from 'vitest'
import { ReservationLedger } from './ledger.js'
import { restock, Shelf } from './shelf.js'

function stocked(): ReservationLedger {
  const shelf = new Shelf()
  restock(shelf, 'oats', 3)
  return new ReservationLedger(shelf)
}

describe('ReservationLedger', () => {
  it('holds reserved stock back from other orders', () => {
    const ledger = stocked()
    expect(ledger.reserve('a', 'oats', 2)).toBe(true)
    expect(ledger.reserve('b', 'oats', 2)).toBe(false)
  })

  it('frees the stock on release', () => {
    const ledger = stocked()
    ledger.reserve('a', 'oats', 3)
    ledger.release('a')
    expect(ledger.available('oats')).toBe(3)
  })
})
