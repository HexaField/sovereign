import { hasStock, Shelf } from '../stock/shelf.js'

export interface OrderLine {
  sku: string
  count: number
  price: number
}

export interface Order {
  id: string
  lines: OrderLine[]
}

export function orderTotal(order: Order): number {
  return order.lines.reduce((sum, line) => sum + line.count * line.price, 0)
}

export function formatReceipt(order: Order): string {
  const lines = order.lines.map((line) => `${line.count} x ${line.sku}`)
  return [`Order ${order.id}`, ...lines, `Total ${orderTotal(order)}`].join('\n')
}

export function placeOrder(order: Order, shelf: Shelf): string {
  for (const line of order.lines) {
    if (!hasStock(shelf, line.sku, line.count)) throw new Error(`Out of stock: ${line.sku}`)
  }
  for (const line of order.lines) shelf.take(line.sku, line.count)
  return formatReceipt(order)
}
