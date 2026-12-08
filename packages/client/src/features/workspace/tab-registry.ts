// The workspace tabs, for both layouts. Each tab says which layouts list it in their tab bar and which panel each
// layout renders for it; the desktop sidebar and the phone tab strip both render from this one list.
//
// Plain data with lazy loaders (no JSX), so the store can derive its tab lists from it and tests can read it.

import type { Component } from 'solid-js'
import type * as Icons from '../../ui/icons.js'

export type WorkspaceLayout = 'desktop' | 'phone'

/** The name of an icon component exported by `ui/icons.tsx`. */
export type IconName = {
  [K in keyof typeof Icons]: (typeof Icons)[K] extends (...a: never[]) => unknown ? K : never
}[keyof typeof Icons]

export type PanelLoader = () => Promise<{ default: Component }>

export interface WorkspaceTabDef {
  readonly id: string
  readonly title: string
  readonly icon: IconName
  /** The layouts whose tab bar lists this tab. A tab with a panel but no listing is opened from elsewhere. */
  readonly shownIn: readonly WorkspaceLayout[]
  /** The panel each layout renders when the tab is active. Desktop panels fill the sidebar. */
  readonly panel: Readonly<Partial<Record<WorkspaceLayout, PanelLoader>>>
}

const filePanel: PanelLoader = () => import('./panels/FilePanel.js')
const gitPanel: PanelLoader = () => import('./panels/GitPanel.js')

export const WORKSPACE_TABS = [
  // Desktop shows files in the main content area, not as a sidebar tab.
  { id: 'files', title: 'Files', icon: 'FilesIcon', shownIn: ['phone'], panel: { phone: filePanel } },
  {
    id: 'git',
    title: 'Git',
    icon: 'GitIcon',
    shownIn: ['desktop', 'phone'],
    panel: { desktop: gitPanel, phone: gitPanel }
  },
  {
    id: 'diff',
    title: 'Diff',
    icon: 'DiffIcon',
    shownIn: ['desktop', 'phone'],
    // The desktop sidebar lists the changed files and the diff fills the main area; the phone shows the diff itself.
    panel: {
      desktop: () => import('../diff/DiffSidebar.js').then((m) => ({ default: m.DiffSidebar })),
      phone: () => import('../diff/DiffContentPanel.js').then((m) => ({ default: m.DiffContentPanel }))
    }
  },
  {
    id: 'planning',
    title: 'Planning',
    icon: 'PlanningIcon',
    shownIn: ['desktop', 'phone'],
    panel: { desktop: () => import('./panels/PlanningPanel.js'), phone: () => import('./panels/PlanningPanel.js') }
  },
  // Opened from the Planning panel (openPlanningDAG); desktop shows it in the main content area.
  {
    id: 'planning-dag',
    title: 'Planning graph',
    icon: 'PlanningIcon',
    shownIn: [],
    panel: { phone: () => import('./panels/PlanningDAGTab.js') }
  },
  {
    id: 'tasks',
    title: 'Tasks',
    icon: 'TasksIcon',
    shownIn: ['desktop'],
    panel: { desktop: () => import('./panels/TasksPanel.js') }
  },
  {
    id: 'notifications',
    title: 'Notifications',
    icon: 'NotificationsIcon',
    shownIn: ['desktop', 'phone'],
    panel: {
      desktop: () => import('./panels/NotificationsPanel.js'),
      phone: () => import('./panels/NotificationsPanel.js')
    }
  },
  {
    id: 'terminal',
    title: 'Terminal',
    icon: 'TerminalIcon',
    shownIn: ['desktop', 'phone'],
    panel: { desktop: () => import('./panels/TerminalPanel.js'), phone: () => import('./panels/TerminalPanel.js') }
  },
  {
    id: 'recordings',
    title: 'Recordings',
    icon: 'RecordingIcon',
    shownIn: ['desktop', 'phone'],
    panel: { desktop: () => import('./panels/RecordingsPanel.js'), phone: () => import('./panels/RecordingsPanel.js') }
  },
  {
    id: 'meetings',
    title: 'Meetings',
    icon: 'MeetingsIcon',
    shownIn: ['desktop', 'phone'],
    panel: {
      desktop: () => import('../meetings/MeetingsPanel.js').then((m) => ({ default: m.MeetingsPanel })),
      phone: () => import('../meetings/MeetingsPanel.js').then((m) => ({ default: m.MeetingsPanel }))
    }
  },
  {
    id: 'logs',
    title: 'Logs',
    icon: 'LogsIcon',
    shownIn: ['desktop', 'phone'],
    panel: { desktop: () => import('./panels/LogsPanel.js'), phone: () => import('./panels/LogsPanel.js') }
  }
] as const satisfies readonly WorkspaceTabDef[]

type Tab = (typeof WORKSPACE_TABS)[number]

export type WorkspaceTabId = Tab['id']
/** Tabs the desktop sidebar lists. */
export type SidebarTab = Tab extends infer T
  ? T extends Tab
    ? 'desktop' extends T['shownIn'][number]
      ? T['id']
      : never
    : never
  : never
/** Tabs the phone can show (listed, or opened from elsewhere). */
export type MobileTab = Tab extends infer T
  ? T extends Tab
    ? 'phone' extends keyof T['panel']
      ? T['id']
      : never
    : never
  : never

/** A tab definition with its id narrowed to the registry's ids. */
export type WorkspaceTab = WorkspaceTabDef & { readonly id: WorkspaceTabId }
const ALL: readonly WorkspaceTab[] = WORKSPACE_TABS

/** The tabs a layout lists, in order. */
export function tabsShownIn(layout: WorkspaceLayout): WorkspaceTab[] {
  return ALL.filter((t) => t.shownIn.includes(layout))
}

export function tabById(id: WorkspaceTabId): WorkspaceTab | undefined {
  return ALL.find((t) => t.id === id)
}

/** The panel `layout` renders for tab `id`, or undefined when it has none. */
export function panelLoader(id: WorkspaceTabId, layout: WorkspaceLayout): PanelLoader | undefined {
  return tabById(id)?.panel[layout]
}
