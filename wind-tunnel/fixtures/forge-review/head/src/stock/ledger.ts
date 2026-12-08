import { Shelf } from './shelf.js'

/** Stock promised to orders that are being placed but not yet taken from the shelf. */
export class ReservationLedger {
  private readonly held = new Map<string, Map<string, number>>()

  constructor(private readonly shelf: Shelf) {}

  available(sku: string): number {
    let reserved = 0
    for (const lines of this.held.values()) reserved += lines.get(sku) ?? 0
    return this.shelf.quantity(sku) - reserved
  }

  reserve(orderId: string, sku: string, count: number): boolean {
    if (this.available(sku) < count) return false
    const lines = this.held.get(orderId) ?? new Map<string, number>()
    lines.set(sku, (lines.get(sku) ?? 0) + count)
    this.held.set(orderId, lines)
    return true
  }

  release(orderId: string): void {
    this.held.delete(orderId)
  }
}
