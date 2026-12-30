// The Work item whose Forge card is open in the workspace (WorkCard.tsx, drawn by the workspace's MainContentArea in
// the Files or Review view's place). One card for the open thread, so the state is module-level, like
// thread-panel.ts: the Work tab sets it, the workspace reads it, the thread panel keeps it in step with the list.
import { createSignal } from 'solid-js'
import { setActiveView } from '../nav/store.js'
import { showWorkspace } from '../workspace/store.js'
import { setPanelOpen } from './thread-panel.js'
import type { WorkItem } from './work-model.js'

export interface OpenWorkCard {
  /** The thread that owns the item; the card shows only while that thread is open. */
  threadId: string
  /** The item as the Work list last read it; it has a `nodeId` and a `membrane`. */
  item: WorkItem
}

export const [workCard, setWorkCard] = createSignal<OpenWorkCard | null>(null)

/** Opens the item's card in the workspace: the thread panel closes and the workspace shows if the chat covers it. */
export function openWorkCard(threadId: string, item: WorkItem): void {
  if (!item.nodeId || !item.membrane) return
  setWorkCard({ threadId, item })
  setPanelOpen(false)
  setActiveView('workspace')
  showWorkspace()
}

export function closeWorkCard(): void {
  setWorkCard(null)
}

/**
 * The thread's list was read again: the open card follows its item, and closes once the item has left the thread
 * (moved, released) or lost its Forge node.
 */
export function syncWorkCard(threadId: string, items: WorkItem[]): void {
  const open = workCard()
  if (!open || open.threadId !== threadId) return
  const item = items.find((i) => i.taskId === open.item.taskId)
  if (!item?.nodeId || !item.membrane) setWorkCard(null)
  else if (item !== open.item) setWorkCard({ threadId, item })
}
