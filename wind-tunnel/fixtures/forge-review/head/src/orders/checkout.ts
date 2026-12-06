import { ReservationLedger } from '../stock/ledger.js'
import { Shelf } from '../stock/shelf.js'
import { formatReceipt } from './receipt.js'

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

export function placeOrder(order: Order, shelf: Shelf, ledger: ReservationLedger): string {
  for (const line of order.lines) {
    if (!ledger.reserve(order.id, line.sku, line.count)) {
      ledger.release(order.id)
      throw new Error(`Out of stock: ${line.sku}`)
    }
  }
  for (const line of order.lines) shelf.take(line.sku, line.count)
  ledger.release(order.id)
  return formatReceipt(order)
}
