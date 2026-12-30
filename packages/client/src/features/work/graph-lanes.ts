// The lanes of a commit graph, as a pure function. Rows come newest first, every commit before its parents
// (`git log --topo-order`). A lane is a column that waits for the commit its line ends at. Each row says which
// lines run through it, which arrive from above into the commit's dot and which leave below to its parents.

export interface LaneInput {
  id: string
  parents: string[]
}

export interface LaneRow {
  id: string
  /** The column of the dot */
  col: number
  /** The colour of the dot's lane (an index; the palette is the view's) */
  color: number
  /** Lines that run the whole height of the row, untouched by this commit */
  through: Array<{ col: number; color: number }>
  /** Lines from the top edge of the row into the dot: its own lane and each lane that ends here */
  ins: Array<{ from: number; color: number }>
  /** Lines from the dot to the bottom edge, one per parent that is in the graph */
  outs: Array<{ to: number; color: number }>
}

export interface Lanes {
  rows: LaneRow[]
  /** Columns the widest row uses */
  width: number
}

interface Lane {
  /** The commit this lane's line runs to */
  waits: string
  color: number
}

/**
 * Lay out `commits` in lanes. A parent that is not in `commits` (below the cut) gets no line. The first parent
 * keeps the commit's lane and colour; each further parent starts a lane of a new colour, unless a lane already
 * waits for it, which the line then joins.
 */
export function layoutLanes(commits: LaneInput[]): Lanes {
  const known = new Set(commits.map((c) => c.id))
  const lanes: Array<Lane | null> = []
  let nextColor = 0
  let width = 0
  const rows: LaneRow[] = []

  const free = (): number => {
    const i = lanes.indexOf(null)
    return i === -1 ? lanes.length : i
  }

  for (const c of commits) {
    const waiting = lanes.flatMap((l, i) => (l?.waits === c.id ? [i] : []))
    const col = waiting.length ? waiting[0] : free()
    const color = waiting.length ? lanes[col]!.color : nextColor++
    const ins = waiting.map((i) => ({ from: i, color: lanes[i]!.color }))
    const ended = new Set(waiting)
    const through = lanes.flatMap((l, i) => (l && !ended.has(i) ? [{ col: i, color: l.color }] : []))
    for (const i of waiting) lanes[i] = null

    const outs: LaneRow['outs'] = []
    c.parents
      .filter((p) => known.has(p))
      .forEach((p, n) => {
        const joined = lanes.findIndex((l) => l?.waits === p)
        if (joined !== -1) {
          outs.push({ to: joined, color: lanes[joined]!.color })
          return
        }
        const to = n === 0 ? col : free()
        // The first parent continues this lane; a second one starts its own.
        const laneColor = n === 0 ? color : nextColor++
        lanes[to] = { waits: p, color: laneColor }
        outs.push({ to, color: laneColor })
      })
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop()
    width = Math.max(
      width,
      col + 1,
      ...ins.map((x) => x.from + 1),
      ...through.map((x) => x.col + 1),
      ...outs.map((x) => x.to + 1)
    )
    rows.push({ id: c.id, col, color, through, ins, outs })
  }
  return { rows, width }
}

/**
 * The commits a branch adds: those reachable from `tip` through the parents, not going past `stopAt` (the merge
 * base, which belongs to the base). `stopAt` itself is not in the set.
 */
export function branchCommits(commits: LaneInput[], tip: string, stopAt: string | null): Set<string> {
  const byId = new Map(commits.map((c) => [c.id, c]))
  const seen = new Set<string>()
  const stack = [tip]
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id) || id === stopAt) continue
    const c = byId.get(id)
    if (!c) continue
    seen.add(id)
    stack.push(...c.parents)
  }
  return seen
}
