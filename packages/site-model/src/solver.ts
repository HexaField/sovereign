// Levenberg–Marquardt with a Huber loss on the pixel residuals and a box projection, written for the registration
// solver. Deterministic: no random start, no clock. The Jacobian is a central difference.

import { gradient, normalMatrix, solve, type Mat } from './linalg.js'

export interface Residuals {
  /** One entry per observed point: the pixel residual (x, y). Huber applies to the length of each. */
  pairs: [number, number][]
  /** Prior residuals, already scaled to pixels. Quadratic. */
  priors: number[]
}

export interface LmOptions {
  x0: number[]
  residuals: (x: number[]) => Residuals
  /** Clamp a vector into its bounds, in place. */
  project: (x: number[]) => void
  /** Huber threshold in pixels. */
  huberPx: number
  maxIterations?: number
}

export interface LmResult {
  x: number[]
  cost: number
  iterations: number
}

function flatten(r: Residuals): number[] {
  const out: number[] = []
  for (const [a, b] of r.pairs) out.push(a, b)
  for (const p of r.priors) out.push(p)
  return out
}

/** Huber cost: quadratic below `delta`, linear above. */
export function huberCost(r: Residuals, delta: number): number {
  let c = 0
  for (const [a, b] of r.pairs) {
    const e = Math.hypot(a, b)
    c += e <= delta ? 0.5 * e * e : delta * (e - 0.5 * delta)
  }
  for (const p of r.priors) c += 0.5 * p * p
  return c
}

/** The Jacobian of the flattened residual vector, by central differences. Rows are residuals. */
export function jacobian(residuals: (x: number[]) => Residuals, x: number[]): Mat {
  const n = x.length
  const base = flatten(residuals(x))
  const rows: number[][] = base.map(() => new Array<number>(n).fill(0))
  for (let p = 0; p < n; p++) {
    const h = 1e-6 * Math.max(1, Math.abs(x[p]!))
    const up = [...x]
    const dn = [...x]
    up[p]! += h
    dn[p]! -= h
    const a = flatten(residuals(up))
    const b = flatten(residuals(dn))
    for (let i = 0; i < base.length; i++) rows[i]![p] = (a[i]! - b[i]!) / (2 * h)
  }
  return rows
}

export function levenbergMarquardt(opts: LmOptions): LmResult {
  const n = opts.x0.length
  const maxIter = opts.maxIterations ?? 200
  const x = [...opts.x0]
  opts.project(x)
  let r = opts.residuals(x)
  let cost = huberCost(r, opts.huberPx)
  let lambda = 1e-3
  let iterations = 0

  for (; iterations < maxIter; iterations++) {
    const j = jacobian(opts.residuals, x)
    const flat = flatten(r)
    // IRLS weights: Huber on each point's residual length, 1 for priors
    const w: number[] = []
    for (const [a, b] of r.pairs) {
      const e = Math.hypot(a, b)
      const wi = e <= opts.huberPx ? 1 : opts.huberPx / e
      w.push(wi, wi)
    }
    for (let i = 0; i < r.priors.length; i++) w.push(1)
    // Jᵀ W J: scale each row by the square root of its weight, so the weight enters once
    const jw = j.map((row, i) => row.map((v) => v * Math.sqrt(w[i]!)))
    const a = normalMatrix(jw, n)
    // Weighted gradient: Jᵀ W r
    const g = gradient(
      j,
      flat.map((v, i) => v * w[i]!),
      n
    )
    let improved = false
    for (let tries = 0; tries < 12; tries++) {
      const damped = a.map((row, p) => row.map((v, q) => (p === q ? v + lambda * Math.max(v, 1e-9) : v)))
      const step = solve(
        damped,
        g.map((v) => -v)
      )
      if (!step) {
        lambda *= 10
        continue
      }
      const trial = x.map((v, p) => v + step[p]!)
      opts.project(trial)
      const tr = opts.residuals(trial)
      const tc = huberCost(tr, opts.huberPx)
      if (Number.isFinite(tc) && tc < cost) {
        const gain = cost - tc
        for (let p = 0; p < n; p++) x[p] = trial[p]!
        r = tr
        cost = tc
        lambda = Math.max(lambda / 3, 1e-12)
        improved = true
        if (gain < 1e-10 * (1 + cost)) return { x, cost, iterations: iterations + 1 }
        break
      }
      lambda *= 4
    }
    if (!improved) break
  }
  return { x, cost, iterations }
}
