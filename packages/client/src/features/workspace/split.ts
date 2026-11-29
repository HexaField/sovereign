// The split between the workspace (the IDE) and the chat: one model for the desktop (side by side, chat on
// the right) and the phone (workspace above chat). Sizes are the chat pane's, along the split axis.

/** Which panes show. 'chat': the workspace is closed. 'split': both. 'ide': the chat is closed. */
export type SplitState = 'chat' | 'split' | 'ide'

/** 'x': the desktop, side by side. 'y': the phone, stacked. */
export type SplitAxis = 'x' | 'y'

export interface Split {
  state: SplitState
  /** The chat pane's size while both panes show; 0 in 'ide', the whole container in 'chat'. */
  chatPx: number
}

/**
 * Each end of the split has a snap zone: SNAP_FRACTION of the container, held between these pixel bounds so
 * that a pane stays usable on a small screen and the zone stays near the edge on a large one. A pane dragged
 * smaller than the zone closes.
 */
export interface SnapBounds {
  min: number
  max: number
}
export const SNAP_FRACTION = 0.2
export const DESKTOP_SNAP: SnapBounds = { min: 240, max: 320 }
/** On a phone the lower bound holds the chat input as it is while focused, about 180 px of stacked buttons. */
export const PHONE_SNAP: SnapBounds = { min: 200, max: 240 }

export function snapZone(container: number, bounds: SnapBounds): number {
  return Math.min(bounds.max, Math.max(bounds.min, container * SNAP_FRACTION))
}

/** Where a drag that asks for a chat of `chatPx` puts the split: it follows the pointer between the zones. */
export function snapSplit(chatPx: number, container: number, bounds: SnapBounds): Split {
  const zone = snapZone(container, bounds)
  if (chatPx < zone) return { state: 'ide', chatPx: 0 }
  if (chatPx > container - zone) return { state: 'chat', chatPx: container }
  return { state: 'split', chatPx }
}

/**
 * A remembered chat size fitted to the container it shows in now (a narrower window, an open on-screen
 * keyboard): outside both snap zones. A container too small for both gives the chat its zone first.
 */
export function fitChat(chatPx: number, container: number, bounds: SnapBounds): number {
  const zone = snapZone(container, bounds)
  return Math.min(container, Math.max(zone, Math.min(chatPx, container - zone)))
}

/** The header's expand/collapse button and Cmd/Ctrl+Shift+E: close the workspace, or return to the split. */
export function toggledSplit(state: SplitState): SplitState {
  return state === 'split' ? 'chat' : 'split'
}

/** What that button does from `state`. */
export const TOGGLE_LABEL: Record<SplitState, string> = {
  split: 'Hide workspace',
  chat: 'Show workspace',
  ide: 'Show chat'
}

/**
 * The room the handle between the panes takes, of its full size. It has it while both panes show and while a
 * drag is under way. `rest` is the committed state, so a drag keeps its handle until release. At rest a closed
 * chat leaves the phone its bar at the bottom, to bring the chat back with; the desktop has its edge tab for
 * that, which takes no room. A closed workspace leaves nothing: the header button reopens the split.
 */
export function handleRoom(rest: SplitState, axis: SplitAxis, dragging: boolean, handlePx: number): number {
  return dragging || rest === 'split' || (rest === 'ide' && axis === 'y') ? handlePx : 0
}

/** The desktop's tab at the right edge, over the workspace: it shows while the chat rests closed. */
export function edgeTabShows(rest: SplitState, axis: SplitAxis, dragging: boolean): boolean {
  return rest === 'ide' && axis === 'x' && !dragging
}

/** The persisted state. Older builds stored two flags instead: chatExpanded and chatCollapsed. */
export function storedSplit(stored: string | null, chatExpanded: boolean, chatCollapsed: boolean): SplitState {
  if (stored === 'chat' || stored === 'split' || stored === 'ide') return stored
  if (chatExpanded) return 'chat'
  return chatCollapsed ? 'ide' : 'split'
}
