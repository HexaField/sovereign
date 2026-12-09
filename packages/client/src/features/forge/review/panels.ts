// The widths of the Graph diff's three panels: steps | graph | diff. Two dividers, each with the snap rules of the
// workspace/chat split (../../workspace/split.ts). The step list snaps shut to the left; between the graph and the
// diff pane either one snaps shut. Wide layout only.

import { fitChat, snapSplit, snapZone, type SnapBounds, type SplitState } from '../../workspace/split.js'

export const DIVIDER_PX = 4
/** The step list's minimum width: dragged narrower, it closes. */
const STEPS_SNAP: SnapBounds = { min: 200, max: 200 }
/** What a wider step list leaves for the graph and the diff. */
const REST_MIN_PX = 320
/** The minimum width of the graph and of the diff pane: dragged narrower, either one closes. */
const DIFF_SNAP: SnapBounds = { min: 280, max: 280 }

export interface Panels {
  /** The step list's width while it is open; kept while it is shut. */
  stepsPx: number
  stepsClosed: boolean
  /** The diff pane's width beside the graph; null until the user sizes it. */
  diffPx: number | null
  /** As in split.ts, with the diff pane on the right: 'split' both, 'ide' the diff is shut, 'chat' the graph is. */
  diff: SplitState
}

export const DEFAULT_PANELS: Panels = { stepsPx: 340, stepsClosed: false, diffPx: null, diff: 'split' }

/** The step list's width as it fits `room`, the width it shares with the graph and the diff. */
export function stepsWidth(p: Panels, room: number): number {
  return Math.max(snapZone(room, STEPS_SNAP), Math.min(p.stepsPx, room - REST_MIN_PX))
}

/** Where a drag that asks for a step list of `px` puts it. It never closes the other two. */
export function dragSteps(p: Panels, px: number, room: number): Panels {
  if (px < snapZone(room, STEPS_SNAP)) return { ...p, stepsClosed: true }
  return { ...p, stepsClosed: false, stepsPx: stepsWidth({ ...p, stepsPx: px }, room) }
}

/** The diff pane's width as it fits `room`, the width it shares with the graph. */
export function diffWidth(p: Panels, room: number): number {
  return fitChat(p.diffPx ?? Math.min(760, room * 0.55), room, DIFF_SNAP)
}

/** Where a drag that asks for a diff pane of `px` puts it. A closed pane keeps its width for the next time. */
export function dragDiff(p: Panels, px: number, room: number): Panels {
  const rest = snapSplit(px, room, DIFF_SNAP)
  return rest.state === 'split' ? { ...p, diff: 'split', diffPx: rest.chatPx } : { ...p, diff: rest.state }
}

const width = (v: unknown): v is number => typeof v === 'number' && v > 0

/** The stored panels; the default for each part that is missing or wrong. */
export function parsePanels(stored: string | null): Panels {
  let v: Partial<Panels> = {}
  try {
    v = (JSON.parse(stored ?? 'null') as Partial<Panels> | null) ?? {}
  } catch {
    /* not JSON: the defaults */
  }
  return {
    stepsPx: width(v.stepsPx) ? v.stepsPx : DEFAULT_PANELS.stepsPx,
    stepsClosed: v.stepsClosed === true,
    diffPx: width(v.diffPx) ? v.diffPx : DEFAULT_PANELS.diffPx,
    diff: v.diff === 'ide' || v.diff === 'chat' ? v.diff : 'split'
  }
}
