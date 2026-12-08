// A description's change map as a reviewer works through it: each step with the
// change units it covers. With a change-map block the block says which units
// (`checkChangeMap`); without one the step's code spans are matched against the
// units.

import type { ChangeMapReview, ChangeMapStep, ChangeUnit } from '../contract.js'
import { parseChangeMapBody, type Step } from './body.js'
import { checkChangeMap } from './check.js'

/** Words in code spans that are keywords or common type names, not the name of a symbol a step means */
const SKIPPED_WORDS = new Set(
  [
    'fn pub new let const async self Self true false null None Some String Vec Option Result impl mut await return',
    'use mod crate super type str bool u8 u32 u64 i32 i64 usize f64 Box Arc Rc any void number string boolean',
    'undefined this from into Ok Err get set'
  ]
    .join(' ')
    .split(' ')
)

const isPathSpan = (s: string) =>
  !/[\s(){},]/.test(s) &&
  (s.includes('/') || /\.(rs|ts|tsx|js|jsx|mjs|cjs|svelte|vue|json|toml|css|html|sh|py|ya?ml|sql|md)$/.test(s))

/** Whether a path span names a file: the path or its ending, or with a trailing `/` or `*` a folder above it */
function namesPath(span: string, path: string): boolean {
  const prefix = span.replace(/\*.*$/, '')
  return /[*/]$/.test(span)
    ? path.startsWith(prefix) || path.includes(`/${prefix}`)
    : path === prefix || path.endsWith(`/${prefix}`)
}

/**
 * The units a step's code spans name. A step that points at code (a symbol's unit id, a file, a folder) takes just
 * that; one that does not takes the symbols whose names its spans hold (`Grants.mint` holds `Grants` and `mint`).
 */
function unitsNamed(units: readonly ChangeUnit[], step: Step): string[] {
  const ids = new Set(step.code.filter((s) => units.some((u) => u.kind === 'symbol' && u.id === s)))
  const paths = step.code.filter((s) => !ids.has(s) && isPathSpan(s))
  const words = new Set(
    step.code.flatMap((s) => s.match(/[A-Za-z_]\w*/g) ?? []).filter((w) => w.length > 2 && !SKIPPED_WORDS.has(w))
  )
  const named =
    ids.size > 0 || paths.length > 0
      ? (u: ChangeUnit) => ids.has(u.id) || paths.some((p) => namesPath(p, u.path))
      : (u: ChangeUnit) => u.name !== undefined && words.has(u.name)
  return units.filter(named).map((u) => u.id)
}

export function changeMapReview(units: readonly ChangeUnit[], body: string): ChangeMapReview {
  const parsed = parseChangeMapBody(body)
  const bound = parsed.binding !== null || parsed.bindingErrors.length > 0
  const check = bound ? checkChangeMap(units, parsed) : undefined
  const stepOf = (key: string, step: Step): ChangeMapStep => ({
    key,
    text: step.text,
    units: check ? (check.steps[key] ?? []) : unitsNamed(units, step)
  })
  return {
    bound,
    problems: check?.problems ?? [],
    shifts: parsed.shifts.map((step, i) => stepOf(`s${i + 1}`, step)),
    groups: parsed.groups.map((group, i) => ({
      title: group.title,
      steps: group.items.map((step, j) => stepOf(`${i + 1}.${j + 1}`, step))
    }))
  }
}
