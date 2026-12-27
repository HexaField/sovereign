// Ground surface: spot heights, linear interpolation over a Delaunay triangulation, nearest spot outside.
// With no spot, a plane at the manifest's `groundZ`. Engine frame, metres. Bowyer–Watson, no dependency.

export interface Spot {
  x: number
  y: number
  z: number
}

export interface Ground {
  /** Ground height at (x, y). */
  heightAt(x: number, y: number): number
  readonly spots: readonly Spot[]
}

type Tri = [number, number, number]

/** Triangles (indices into `pts`) of the Delaunay triangulation. Collinear or fewer than 3 points give none. */
export function delaunay(pts: readonly { x: number; y: number }[]): Tri[] {
  const n = pts.length
  if (n < 3) return []
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of pts) {
    minX = Math.min(minX, p.x)
    minY = Math.min(minY, p.y)
    maxX = Math.max(maxX, p.x)
    maxY = Math.max(maxY, p.y)
  }
  const span = Math.max(maxX - minX, maxY - minY, 1e-9)
  const mx = (minX + maxX) / 2
  const my = (minY + maxY) / 2
  // A super-triangle far larger than the point set
  const all = [
    ...pts.map((p) => ({ x: p.x, y: p.y })),
    { x: mx - 50 * span, y: my - 30 * span },
    { x: mx, y: my + 60 * span },
    { x: mx + 50 * span, y: my - 30 * span }
  ]
  let tris: Tri[] = [[n, n + 1, n + 2]]

  const inCircle = (t: Tri, p: { x: number; y: number }): boolean => {
    const [a, b, c] = t.map((i) => all[i]!) as [
      { x: number; y: number },
      { x: number; y: number },
      { x: number; y: number }
    ]
    const ax = a.x - p.x
    const ay = a.y - p.y
    const bx = b.x - p.x
    const by = b.y - p.y
    const cx = c.x - p.x
    const cy = c.y - p.y
    const det =
      (ax * ax + ay * ay) * (bx * cy - cx * by) -
      (bx * bx + by * by) * (ax * cy - cx * ay) +
      (cx * cx + cy * cy) * (ax * by - bx * ay)
    const orient = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
    return orient > 0 ? det > 0 : det < 0
  }

  for (let i = 0; i < n; i++) {
    const p = all[i]!
    const bad = tris.filter((t) => inCircle(t, p))
    const edges = new Map<string, [number, number]>()
    for (const t of bad) {
      for (const [u, v] of [
        [t[0], t[1]],
        [t[1], t[2]],
        [t[2], t[0]]
      ] as [number, number][]) {
        const key = u < v ? `${u}:${v}` : `${v}:${u}`
        if (edges.has(key)) edges.delete(key)
        else edges.set(key, [u, v])
      }
    }
    tris = tris.filter((t) => !bad.includes(t))
    for (const [u, v] of edges.values()) {
      const a = all[u]!
      const b = all[v]!
      const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)
      if (Math.abs(cross) > 1e-12 * span * span) tris.push([u, v, i])
    }
  }
  return tris.filter((t) => t.every((i) => i < n))
}

/** The ground of a site: spots in the engine frame, and the fallback plane height. */
export function createGround(spots: readonly Spot[], groundZ: number): Ground {
  // Drop duplicate positions: the first one wins
  const seen = new Set<string>()
  const unique = spots.filter((s) => {
    const key = `${s.x}:${s.y}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const tris = delaunay(unique)

  const nearest = (x: number, y: number): number => {
    let best = unique[0]!
    let bestD = Infinity
    for (const s of unique) {
      const d = (s.x - x) ** 2 + (s.y - y) ** 2
      if (d < bestD) {
        bestD = d
        best = s
      }
    }
    return best.z
  }

  return {
    spots: unique,
    heightAt(x: number, y: number): number {
      if (unique.length === 0) return groundZ
      for (const t of tris) {
        const [a, b, c] = [unique[t[0]]!, unique[t[1]]!, unique[t[2]]!]
        const det = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y)
        const l1 = ((b.y - c.y) * (x - c.x) + (c.x - b.x) * (y - c.y)) / det
        const l2 = ((c.y - a.y) * (x - c.x) + (a.x - c.x) * (y - c.y)) / det
        const l3 = 1 - l1 - l2
        const eps = -1e-9
        if (l1 >= eps && l2 >= eps && l3 >= eps) return l1 * a.z + l2 * b.z + l3 * c.z
      }
      return nearest(x, y)
    }
  }
}
