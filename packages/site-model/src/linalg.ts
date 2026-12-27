// Small dense linear algebra for the solver. Matrices are arrays of rows. No dependency.

export type Mat = number[][]
export type Vec3 = [number, number, number]

export function zeros(rows: number, cols: number): Mat {
  return Array.from({ length: rows }, () => new Array<number>(cols).fill(0))
}

/** `JᵀJ` for a Jacobian given as rows (one row per residual). */
export function normalMatrix(j: Mat, cols: number): Mat {
  const a = zeros(cols, cols)
  for (const row of j) {
    for (let p = 0; p < cols; p++) {
      const rp = row[p]!
      if (rp === 0) continue
      for (let q = p; q < cols; q++) a[p]![q]! += rp * row[q]!
    }
  }
  for (let p = 0; p < cols; p++) for (let q = 0; q < p; q++) a[p]![q] = a[q]![p]!
  return a
}

/** `Jᵀ w` where each residual row has a weight. */
export function gradient(j: Mat, r: number[], cols: number): number[] {
  const g = new Array<number>(cols).fill(0)
  for (let i = 0; i < j.length; i++) {
    const row = j[i]!
    for (let p = 0; p < cols; p++) g[p]! += row[p]! * r[i]!
  }
  return g
}

/**
 * Solve `A x = b` by Gaussian elimination with partial pivoting.
 * Returns undefined when `A` is singular (a pivot under `tiny` times the largest entry).
 */
export function solve(a: Mat, b: number[]): number[] | undefined {
  const n = b.length
  const m = a.map((row, i) => [...row, b[i]!])
  let scale = 0
  for (const row of a) for (const v of row) scale = Math.max(scale, Math.abs(v))
  const tiny = 1e-13 * (scale || 1)
  for (let c = 0; c < n; c++) {
    let pivot = c
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r]![c]!) > Math.abs(m[pivot]![c]!)) pivot = r
    if (Math.abs(m[pivot]![c]!) <= tiny) return undefined
    ;[m[c], m[pivot]] = [m[pivot]!, m[c]!]
    for (let r = c + 1; r < n; r++) {
      const f = m[r]![c]! / m[c]![c]!
      if (f === 0) continue
      for (let k = c; k <= n; k++) m[r]![k]! -= f * m[c]![k]!
    }
  }
  const x = new Array<number>(n).fill(0)
  for (let r = n - 1; r >= 0; r--) {
    let s = m[r]![n]!
    for (let k = r + 1; k < n; k++) s -= m[r]![k]! * x[k]!
    x[r] = s / m[r]![r]!
  }
  return x
}

/** The inverse of a square matrix, or undefined when it is singular. */
export function invert(a: Mat): Mat | undefined {
  const n = a.length
  const cols: number[][] = []
  for (let c = 0; c < n; c++) {
    const e = new Array<number>(n).fill(0)
    e[c] = 1
    const x = solve(a, e)
    if (!x) return undefined
    cols.push(x)
  }
  return zeros(n, n).map((row, r) => row.map((_, c) => cols[c]![r]!))
}

export function matMul3(a: number[][], b: number[][]): number[][] {
  return a.map((row) => [0, 1, 2].map((c) => row[0]! * b[0]![c]! + row[1]! * b[1]![c]! + row[2]! * b[2]![c]!))
}

export function median(values: number[]): number {
  if (values.length === 0) return 0
  const s = [...values].sort((x, y) => x - y)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}
