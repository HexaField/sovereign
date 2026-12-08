// Does the binding block of a description cover the change: every entry names a
// changed unit, and every unit sits in exactly one change-map bullet. Mental
// model shifts are optional (a small fix has none); a change map is required.
//
// An entry is a unit id, a file path (every unit of the file) or a folder
// ending in `/` (every unit below it). The most specific matching entry wins:
// symbol id, then file path, then folder, then a folder above it. Each of those
// is longer than the next, so the longest matching entry is the winner.

import type { ChangeMapBody } from './body.js'
import { idText, type ChangeUnit } from './units.js'

export interface ChangeMapCheck {
  ok: boolean
  problems: string[]
  /**
   * Step key → ids of the units it describes: for a change-map bullet the units it wins, for a mental model shift
   * every unit its entries name
   */
  steps: Record<string, string[]>
}

function matches(entry: string, unit: ChangeUnit): boolean {
  const path = idText(unit.path)
  return entry === unit.id || entry === path || (entry.endsWith('/') && path.startsWith(entry))
}

export function checkChangeMap(units: readonly ChangeUnit[], body: ChangeMapBody): ChangeMapCheck {
  const problems: string[] = []
  if (body.groups.length === 0) problems.push('The body has no numbered groups with bullets under "Change map".')
  problems.push(...body.bindingErrors)
  const { binding } = body
  if (!binding) {
    if (body.bindingErrors.length === 0) problems.push('The body has no change-map block.')
    return { ok: false, problems, steps: {} }
  }

  const shifts = body.shifts.map((_, i) => `s${i + 1}`)
  const bullets = body.groups.flatMap((g, i) => g.items.map((_, j) => `${i + 1}.${j + 1}`))
  const known = new Set([...shifts, ...bullets])
  for (const key of binding.keys()) {
    if (!known.has(key)) problems.push(`Key ${key} names no step of the body.`)
  }
  for (const key of bullets) {
    if (!binding.get(key)?.length) problems.push(`Change-map bullet ${key} has no entry in the block.`)
  }
  for (const [key, entries] of binding) {
    for (const entry of entries) {
      if (!units.some((u) => matches(entry, u))) problems.push(`Entry ${entry} of ${key} names no changed unit.`)
    }
  }

  const steps: Record<string, string[]> = {}
  for (const key of binding.keys()) if (known.has(key)) steps[key] = []
  for (const unit of units) {
    for (const key of shifts) {
      if (binding.get(key)?.some((e) => matches(e, unit))) steps[key].push(unit.id)
    }
    const claims = bullets.flatMap((key) =>
      (binding.get(key) ?? []).filter((entry) => matches(entry, unit)).map((entry) => ({ key, entry }))
    )
    const longest = Math.max(0, ...claims.map((c) => c.entry.length))
    const winners = claims.filter((c) => c.entry.length === longest)
    const keys = [...new Set(winners.map((c) => c.key))]
    if (keys.length === 0) problems.push(`Unit ${unit.id} is in no change-map bullet.`)
    else if (keys.length === 1) steps[keys[0]].push(unit.id)
    else
      problems.push(
        `Unit ${unit.id} is in more than one change-map bullet (${keys.join(', ')}) by ${winners[0].entry}.`
      )
  }

  return { ok: problems.length === 0, problems, steps }
}
