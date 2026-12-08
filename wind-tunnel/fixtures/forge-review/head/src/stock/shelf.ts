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

export function restock(shelf: Shelf, sku: string, count: number): number {
  if (count <= 0) throw new Error(`Restock needs a positive count, not ${count}`)
  shelf.add(sku, count)
  return shelf.quantity(sku)
}
