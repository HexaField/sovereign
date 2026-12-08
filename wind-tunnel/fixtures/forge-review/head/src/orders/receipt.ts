import { orderTotal, type Order } from './checkout.js'

export function formatReceipt(order: Order): string {
  const lines = order.lines.map((line) => `${line.count} x ${line.sku}`)
  return [`Order ${order.id}`, ...lines, `Total ${orderTotal(order)}`].join('\n')
}
