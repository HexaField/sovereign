import { describe, it, expect } from 'vitest'
import { WORKSPACE_TABS, tabsShownIn, panelLoader, tabById } from './tab-registry.js'
import { SIDEBAR_TABS, MOBILE_TAB_ORDER } from './store.js'

// The tab bars before the registry: WorkspaceView's sidebar (SIDEBAR_TABS + SIDEBAR_ICON_MAP + a Switch of panels)
// and its phone strip (MOBILE_TAB_ORDER + a Switch of panels). The registry must render exactly these.
const DESKTOP_BEFORE = [
  { key: 'git', label: 'Git', icon: 'GitIcon' },
  { key: 'diff', label: 'Diff', icon: 'DiffIcon' },
  { key: 'planning', label: 'Planning', icon: 'PlanningIcon' },
  { key: 'tasks', label: 'Tasks', icon: 'TasksIcon' },
  { key: 'notifications', label: 'Notifications', icon: 'NotificationsIcon' },
  { key: 'terminal', label: 'Terminal', icon: 'TerminalIcon' },
  { key: 'recordings', label: 'Recordings', icon: 'RecordingIcon' },
  { key: 'meetings', label: 'Meetings', icon: 'MeetingsIcon' },
  { key: 'logs', label: 'Logs', icon: 'LogsIcon' }
]

const PHONE_BEFORE = [
  { key: 'files', label: 'Files' },
  { key: 'git', label: 'Git' },
  { key: 'diff', label: 'Diff' },
  { key: 'planning', label: 'Planning' },
  { key: 'notifications', label: 'Notifications' },
  { key: 'terminal', label: 'Terminal' },
  { key: 'recordings', label: 'Recordings' },
  { key: 'meetings', label: 'Meetings' },
  { key: 'logs', label: 'Logs' }
]

// The panels each layout's Switch could render (the phone one also renders planning-dag, opened from Planning).
const DESKTOP_PANELS_BEFORE = [
  'git',
  'diff',
  'planning',
  'tasks',
  'notifications',
  'terminal',
  'recordings',
  'meetings',
  'logs'
]
const PHONE_PANELS_BEFORE = [
  'files',
  'git',
  'diff',
  'planning',
  'planning-dag',
  'notifications',
  'terminal',
  'recordings',
  'meetings',
  'logs'
]

describe('workspace tab registry', () => {
  it('lists the desktop sidebar tabs as before: order, titles, icons', () => {
    expect(tabsShownIn('desktop').map((t) => ({ key: t.id, label: t.title, icon: t.icon }))).toEqual(DESKTOP_BEFORE)
  })

  it('lists the phone tabs as before: order and titles', () => {
    expect(tabsShownIn('phone').map((t) => ({ key: t.id, label: t.title }))).toEqual(PHONE_BEFORE)
  })

  it('the store tab lists derive from it unchanged', () => {
    expect(SIDEBAR_TABS.map((t) => ({ key: t.key, label: t.label }))).toEqual(
      DESKTOP_BEFORE.map(({ key, label }) => ({ key, label }))
    )
    expect(MOBILE_TAB_ORDER).toEqual(PHONE_BEFORE)
  })

  it('has a panel for every tab a layout shows, and the same panels as before', () => {
    for (const layout of ['desktop', 'phone'] as const) {
      for (const tab of tabsShownIn(layout))
        expect(panelLoader(tab.id, layout), `${layout}:${tab.id}`).toBeTypeOf('function')
    }
    const withPanel = (layout: 'desktop' | 'phone') =>
      WORKSPACE_TABS.filter((t) => panelLoader(t.id, layout)).map((t) => t.id)
    expect(withPanel('desktop')).toEqual(DESKTOP_PANELS_BEFORE)
    expect(withPanel('phone')).toEqual(PHONE_PANELS_BEFORE)
  })

  it('the Diff tab shows the sidebar list on desktop and the diff itself on the phone', () => {
    expect(panelLoader('diff', 'desktop')).not.toBe(panelLoader('diff', 'phone'))
  })

  it('ids are unique and lookups find them', () => {
    const ids = WORKSPACE_TABS.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(tabById('files')?.title).toBe('Files')
    expect(tabById('nope' as never)).toBeUndefined()
    expect(panelLoader('files', 'desktop')).toBeUndefined()
  })
})
