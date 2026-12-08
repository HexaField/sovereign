/** What is physically on the shelf, by stock keeping unit. */
export class Shelf {
  private readonly counts = new Map<string, number>()

  quantity(sku: string): number {
    return this.counts.get(sku) ?? 0
  }

  add(sku: string, count: number): void {
    this.counts.set(sku, this.quantity(sku) + count)
  }

  take(sku: string, count: number): void {
    this.counts.set(sku, this.quantity(sku) - count)
  }
}

export function hasStock(shelf: Shelf, sku: string, count: number): boolean {
  return shelf.quantity(sku) >= count
}

export function restock(shelf: Shelf, sku: string, count: number): number {
  shelf.add(sku, count)
  return shelf.quantity(sku)
}
