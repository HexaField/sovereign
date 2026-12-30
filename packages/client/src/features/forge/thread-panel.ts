// Open state of the thread's Decisions / Actions / Work panel (ThreadDecisions). One panel serves the open
// thread, so the state is module-level: thread settings opens it on Work without loading the lazy panel.
import { createSignal } from 'solid-js'

export type ThreadPanelTab = 'decisions' | 'actions' | 'work'

export const [panelTab, setPanelTab] = createSignal<ThreadPanelTab>('decisions')
export const [panelOpen, setPanelOpen] = createSignal(false)

/** Opens the panel on the Work tab, also when the thread owns nothing yet (to add its first PR or issue). */
export function openThreadWork(): void {
  setPanelTab('work')
  setPanelOpen(true)
}
