// The memory rules a model server must pass before it starts. Pure: the numbers
// come from config (`localModels.rules`), the measurements from machine.ts.
// The third rule, every server under MemoryMax with MemorySwapMax=0, is the
// drop-in unit.ts writes.

import type { LocalModelRules } from '@sovereign/config'
import type { Fit } from '@sovereign/core/local-models'
import type { MachineMemory } from './machine.js'

export const GIB = 1024 ** 3

export interface Footprint {
  fileBytes: number
  kvBytes: number
}

export type { Fit }

export interface FitInput {
  model: Footprint
  machine: MachineMemory
  /** GPU memory (shared with RAM) the model being replaced gives back. */
  freedBytes: number
  /** The model files of the other servers that run now. */
  others: Array<{ label: string; fileBytes: number }>
  rules: LocalModelRules
}

const gb = (bytes: number): string => `${Math.max(0, bytes / GIB).toFixed(bytes < 10 * GIB ? 1 : 0)} GB`

export const expectedBytes = (model: Footprint, rules: LocalModelRules): number =>
  model.fileBytes * rules.sizeFactor + model.kvBytes

/** RAM and GPU memory: the checks `force` may override. */
export function memoryReasons({ model, machine, freedBytes, rules }: FitInput): string[] {
  const reasons: string[] = []
  const need = expectedBytes(model, rules)
  const spare = machine.ramAvailable + freedBytes - rules.keepRamFreeGiB * GIB
  if (need > spare)
    reasons.push(`Needs ${gb(need)} of memory. ${gb(spare)} is free after keeping ${rules.keepRamFreeGiB} GB spare.`)
  if (machine.gttFree !== undefined) {
    const needGtt = model.fileBytes + rules.gttHeadroomGiB * GIB
    const room = machine.gttFree + freedBytes - rules.gttReserveGiB * GIB
    if (needGtt > room) reasons.push(`Needs ${gb(needGtt)} of GPU memory. ${gb(room)} is free.`)
  }
  return reasons
}

/** One big model at a time on the shared GPU: never overridden. */
export function sharingReasons({ model, others, rules }: FitInput): string[] {
  const big = (bytes: number) => bytes > rules.bigModelGiB * GIB
  const solo = (bytes: number) => bytes > rules.soloModelGiB * GIB
  const names = (list: FitInput['others']) => list.map((o) => o.label).join(' and ')
  if (others.length && solo(model.fileBytes)) return [`Too large to run beside others. Stop ${names(others)} first.`]
  const huge = others.filter((o) => solo(o.fileBytes))
  if (huge.length) return [`Stop ${names(huge)} first. It is too large to run beside others.`]
  const bigOthers = others.filter((o) => big(o.fileBytes))
  if (big(model.fileBytes) && bigOthers.length)
    return [`Stop ${names(bigOthers)} first. Only one large model runs at a time.`]
  return []
}

export function checkFit(input: FitInput): Fit {
  const shared = sharingReasons(input)
  const memory = memoryReasons(input)
  return { reasons: [...shared, ...memory], forceable: shared.length === 0 && memory.length > 0 }
}
