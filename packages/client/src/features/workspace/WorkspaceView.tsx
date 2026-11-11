import {
  createSignal,
  createEffect,
  onCleanup,
  Show,
  Switch,
  Match,
  lazy,
  For,
  onMount,
  Suspense,
  createMemo
} from 'solid-js'
import type { Component } from 'solid-js'
import {
  GitIcon,
  DiffIcon,
  PlanningIcon,
  TasksIcon,
  NotificationsIcon,
  TerminalIcon,
  RecordingIcon,
  MeetingsIcon,
  LogsIcon
} from '../../ui/icons.js'
import {
  activeSidebarTab,
  setActiveSidebarTab,
  chatExpanded,
  toggleChatExpanded,
  chatPanelWidth,
  setChatPanelWidth,
  sidebarCollapsed,
  setSidebarCollapsed,
  sidebarWidth,
  setSidebarWidth,
  chatCollapsed,
  setChatCollapsed,
  SIDEBAR_TABS,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_SNAP_THRESHOLD,
  CHAT_PANEL_DEFAULT_WIDTH,
  CHAT_PANEL_MIN_WIDTH,
  CHAT_PANEL_MAX_WIDTH,
  CHAT_SNAP_THRESHOLD,
  activeMobileTab,
  setActiveMobileTab,
  swipeMobileTab,
  MOBILE_TAB_ORDER,
  mainContentView,
  issueDetailParams,
  activeWorkspace
} from './store.js'

// Chat imports — lazy-loaded for progressive rendering
const ChatView = lazy(() => import('../chat/ChatView.js').then((m) => ({ default: m.ChatView })))
const InputArea = lazy(() => import('../chat/InputArea.js').then((m) => ({ default: m.InputArea })))
const SubagentView = lazy(() => import('../chat/SubagentView.js').then((m) => ({ default: m.SubagentView })))
import type { SubagentNavEntry } from '../chat/SubagentView.js'
import {
  turns,
  streamingHtml,
  agentStatus,
  liveWork,
  liveThinkingText,
  compacting,
  isRetryCountdownActive,
  retryCountdownSeconds,
  sendMessage,
  abortChat,
  initChatStore
} from '../chat/store.js'
import { threadKey } from '../threads/store.js'
import { createDesktopLayout } from '../../lib/media-query.js'
import { wsStore } from '../../ws/index.js'
import { draftsStore } from '../drafts/index.js'
import type { ChatMessage } from '../chat/types.js'
import { showSimpleView, simpleConversationEntries } from '../chat/simple-conversation-store.js'

const ChatSkeleton: Component = () => (
  <div class="flex flex-1 flex-col gap-3 p-4" style={{ opacity: '0.4' }}>
    <div class="h-8 w-3/4 rounded" style={{ background: 'var(--c-border)' }} />
    <div class="h-6 w-1/2 rounded" style={{ background: 'var(--c-border)' }} />
    <div class="h-8 w-5/6 rounded" style={{ background: 'var(--c-border)' }} />
    <div class="h-6 w-2/3 rounded" style={{ background: 'var(--c-border)' }} />
  </div>
)

// Subagent navigation stack — shared across all chat panels
const [subagentNavStack, setSubagentNavStack] = createSignal<SubagentNavEntry[]>([])

function pushSubagent(sessionKey: string, label: string): void {
  setSubagentNavStack((prev) => [...prev, { sessionKey, label }])
}

function popSubagent(): void {
  setSubagentNavStack((prev) => {
    if (prev.length <= 1) return []
    return prev.slice(0, -1)
  })
}

function navigateToDepth(depth: number): void {
  if (depth === -1) {
    setSubagentNavStack([])
  } else {
    setSubagentNavStack((prev) => prev.slice(0, depth + 1))
  }
}

function isViewingSubagent(): boolean {
  return subagentNavStack().length > 0
}

// Lazy-loaded sidebar panels
const GitPanel = lazy(() => import('./panels/GitPanel.js'))
const PlanningPanel = lazy(() => import('./panels/PlanningPanel.js'))
const NotificationsPanel = lazy(() => import('./panels/NotificationsPanel.js'))
const TerminalPanel = lazy(() => import('./panels/TerminalPanel.js'))
const RecordingsPanel = lazy(() => import('./panels/RecordingsPanel.js'))
const MeetingsPanel = lazy(() =>
  import('../../features/meetings/MeetingsPanel.js').then((m) => ({ default: m.MeetingsPanel }))
)
const TasksPanel = lazy(() => import('./panels/TasksPanel.js'))
const LogsPanel = lazy(() => import('./panels/LogsPanel.js'))
const FilePanel = lazy(() => import('./panels/FilePanel.js'))
const DiffSidebar = lazy(() => import('../../features/diff/DiffSidebar.js').then((m) => ({ default: m.DiffSidebar })))
const DiffContentPanel = lazy(() =>
  import('../../features/diff/DiffContentPanel.js').then((m) => ({ default: m.DiffContentPanel }))
)
const PlanningDAGView = lazy(() => import('./panels/PlanningDAGView.js'))
const IssueDetailView = lazy(() => import('./panels/IssueDetailView.js'))
const DraftEditPanel = lazy(() => import('../../features/drafts/DraftEditPanel.js'))

// Icon component lookup
const SIDEBAR_ICON_MAP: Record<string, Component<{ class?: string }>> = {
  git: GitIcon,
  diff: DiffIcon,
  planning: PlanningIcon,
  tasks: TasksIcon,
  notifications: NotificationsIcon,
  terminal: TerminalIcon,
  recordings: RecordingIcon,
  meetings: MeetingsIcon,
  logs: LogsIcon
}

// §3.3 — Sidebar Tab Bar
const SidebarTabBar: Component = () => {
  return (
    <div class="flex flex-wrap gap-1 border-b px-2 py-1.5" style={{ 'border-color': 'var(--c-border)' }}>
      {SIDEBAR_TABS.map((tab) => {
        const Icon = SIDEBAR_ICON_MAP[tab.iconKey]
        return (
          <button
            class="flex items-center gap-1 rounded px-2 py-1.5 text-xs transition-colors"
            style={{
              background: activeSidebarTab() === tab.key ? 'var(--c-accent)' : 'transparent',
              color: activeSidebarTab() === tab.key ? 'var(--c-text)' : 'var(--c-text-muted)'
            }}
            onClick={() => setActiveSidebarTab(tab.key)}
            title={tab.label}
          >
            {Icon && <Icon class="h-3.5 w-3.5" />}
            <span>{tab.label}</span>
          </button>
        )
      })}
    </div>
  )
}

// §3.3 — Sidebar Panel Content
const SidebarContent: Component = () => {
  return (
    <div class="flex-1 overflow-auto">
      <Suspense
        fallback={
          <p class="p-2 text-xs" style={{ color: 'var(--c-text-muted)' }}>
            Loading...
          </p>
        }
      >
        <Switch>
          <Match when={activeSidebarTab() === 'git'}>
            <GitPanel />
          </Match>
          <Match when={activeSidebarTab() === 'diff'}>
            <DiffSidebar />
          </Match>
          <Match when={activeSidebarTab() === 'planning'}>
            <PlanningPanel />
          </Match>
          <Match when={activeSidebarTab() === 'tasks'}>
            <TasksPanel />
          </Match>
          <Match when={activeSidebarTab() === 'notifications'}>
            <NotificationsPanel />
          </Match>
          <Match when={activeSidebarTab() === 'terminal'}>
            <TerminalPanel />
          </Match>
          <Match when={activeSidebarTab() === 'recordings'}>
            <RecordingsPanel />
          </Match>
          <Match when={activeSidebarTab() === 'meetings'}>
            <MeetingsPanel />
          </Match>
          <Match when={activeSidebarTab() === 'logs'}>
            <LogsPanel />
          </Match>
        </Switch>
      </Suspense>
    </div>
  )
}

// §3.6 — Main Content Area with file tabs and planning views
const MainContentArea: Component = () => {
  const view = mainContentView
  const ws = activeWorkspace

  return (
    <div class="flex flex-1 flex-col overflow-hidden" style={{ background: 'var(--c-bg)' }}>
      <Switch>
        <Match when={draftsStore.selectedDraftId()}>
          <Suspense
            fallback={
              <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                Loading...
              </p>
            }
          >
            <DraftEditPanel />
          </Suspense>
        </Match>
        <Match when={view() === 'planning-dag' && ws()}>
          <Suspense
            fallback={
              <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                Loading...
              </p>
            }
          >
            <PlanningDAGView orgId={ws()!.orgId} />
          </Suspense>
        </Match>
        <Match when={view() === 'issue-detail' && issueDetailParams()}>
          <Suspense
            fallback={
              <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                Loading...
              </p>
            }
          >
            {(() => {
              const params = issueDetailParams()!
              return <IssueDetailView orgId={params.orgId} projectId={params.projectId} issueId={params.issueId} />
            })()}
          </Suspense>
        </Match>
        <Match when={view() === 'diff'}>
          <Suspense
            fallback={
              <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                Loading...
              </p>
            }
          >
            <DiffContentPanel />
          </Suspense>
        </Match>
        <Match when={view() === 'files'}>
          <Suspense
            fallback={
              <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                Loading...
              </p>
            }
          >
            <FilePanel />
          </Suspense>
        </Match>
      </Switch>
    </div>
  )
}

// Generic resize handle hook
function createResizeHandle(opts: {
  getWidth: () => number
  setWidth: (w: number) => void
  minWidth: number
  maxWidth: number
  defaultWidth: number
  snapThreshold: number
  collapsed: () => boolean
  setCollapsed: (v: boolean) => void
  side: 'left' | 'right'
}) {
  const [dragging, setDragging] = createSignal(false)
  const [hovered, setHovered] = createSignal(false)

  const onMouseDown = (e: MouseEvent) => {
    e.preventDefault()
    setDragging(true)
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    const onMouseMove = (e: MouseEvent) => {
      const rawWidth = opts.side === 'right' ? window.innerWidth - e.clientX : e.clientX

      if (opts.collapsed()) {
        // Snap open if dragged past threshold
        if (rawWidth > opts.snapThreshold) {
          opts.setCollapsed(false)
          opts.setWidth(opts.defaultWidth)
        }
      } else {
        // Snap closed if below threshold
        if (rawWidth < opts.snapThreshold) {
          opts.setCollapsed(true)
          opts.setWidth(0)
        } else {
          opts.setWidth(Math.max(opts.minWidth, Math.min(opts.maxWidth, rawWidth)))
        }
      }
    }

    const onMouseUp = () => {
      setDragging(false)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
    }

    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }

  return { dragging, hovered, setHovered, onMouseDown }
}

// Resize divider component
const ResizeDivider: Component<{
  dragging: boolean
  hovered: boolean
  onMouseDown: (e: MouseEvent) => void
  onMouseEnter: () => void
  onMouseLeave: () => void
}> = (props) => {
  return (
    <div
      style={{
        width: '4px',
        cursor: 'col-resize',
        background: props.dragging
          ? 'var(--c-accent)'
          : props.hovered
            ? 'color-mix(in srgb, var(--c-accent) 40%, transparent)'
            : 'var(--c-border)',
        transition: props.dragging ? 'none' : 'background 150ms ease',
        'flex-shrink': '0'
      }}
      onMouseDown={props.onMouseDown}
      onMouseEnter={props.onMouseEnter}
      onMouseLeave={props.onMouseLeave}
    />
  )
}

// Small toggle button to reopen a collapsed panel
const ReopenButton: Component<{ side: 'left' | 'right'; onClick: () => void }> = (props) => {
  return (
    <button
      style={{
        position: 'absolute',
        top: '50%',
        transform: 'translateY(-50%)',
        [props.side === 'left' ? 'left' : 'right']: '0',
        width: '16px',
        height: '48px',
        background: 'var(--c-bg-raised)',
        border: '1px solid var(--c-border)',
        'border-radius': props.side === 'left' ? '0 4px 4px 0' : '4px 0 0 4px',
        cursor: 'pointer',
        display: 'flex',
        'align-items': 'center',
        'justify-content': 'center',
        color: 'var(--c-text-muted)',
        'font-size': '10px',
        'z-index': '10',
        padding: '0'
      }}
      onClick={props.onClick}
      title={props.side === 'left' ? 'Show sidebar' : 'Show chat'}
    >
      {props.side === 'left' ? '›' : '‹'}
    </button>
  )
}

// §3.5 — Right Panel Chat (now functional)
/** Convert simple conversation entries to ChatMessage[] for the summary view.
 *  Shared across all chat rendering paths. */
function summaryMessages(): ChatMessage[] {
  return simpleConversationEntries().map((entry) => ({
    turn: {
      role: entry.role === 'hex' ? ('assistant' as const) : ('user' as const),
      content: entry.text,
      timestamp: new Date(entry.timestamp).getTime(),
      workItems: [],
      thinkingBlocks: [],
      origin: entry.modality !== 'text' ? { modality: entry.modality } : undefined
    }
  }))
}

const ChatPanel: Component = () => {
  // Init chat store for the active thread
  onMount(() => {
    const cleanup = initChatStore(threadKey, wsStore)
    onCleanup(() => cleanup?.())
  })

  const resize = createResizeHandle({
    getWidth: chatPanelWidth,
    setWidth: setChatPanelWidth,
    minWidth: CHAT_PANEL_MIN_WIDTH,
    maxWidth: CHAT_PANEL_MAX_WIDTH,
    defaultWidth: CHAT_PANEL_DEFAULT_WIDTH,
    snapThreshold: CHAT_SNAP_THRESHOLD,
    collapsed: chatCollapsed,
    setCollapsed: setChatCollapsed,
    side: 'right'
  })

  // Build messages from turns — switches to summary view when toggled
  const messages = createMemo((): ChatMessage[] =>
    turns().map((t) => ({
      turn: t,
      pending: t.pending
    }))
  )
  const displayMessages = createMemo((): ChatMessage[] => (showSimpleView() ? summaryMessages() : messages()))
  const simple = () => showSimpleView()

  return (
    <>
      {/* Resize divider */}
      <ResizeDivider
        dragging={resize.dragging()}
        hovered={resize.hovered()}
        onMouseDown={resize.onMouseDown}
        onMouseEnter={() => resize.setHovered(true)}
        onMouseLeave={() => resize.setHovered(false)}
      />
      <Show when={!chatCollapsed()}>
        <div
          class="flex h-full flex-col overflow-hidden"
          style={{
            width: `${chatPanelWidth()}px`,
            'min-width': `${CHAT_PANEL_MIN_WIDTH}px`,
            'max-width': `${CHAT_PANEL_MAX_WIDTH}px`,
            transition: resize.dragging() ? 'none' : 'width 200ms ease'
          }}
        >
          <Suspense fallback={<ChatSkeleton />}>
            <Show
              when={!isViewingSubagent()}
              fallback={
                <SubagentView
                  navStack={subagentNavStack()}
                  parentLabel={threadKey() || 'Main'}
                  onBack={() => popSubagent()}
                  onNavigateTo={navigateToDepth}
                  onViewSubagent={pushSubagent}
                />
              }
            >
              <div
                style={{
                  position: 'relative',
                  display: 'flex',
                  'flex-direction': 'column',
                  flex: '1',
                  'min-height': '0'
                }}
              >
                <ChatView
                  messages={displayMessages()}
                  streamingHtml={simple() ? '' : streamingHtml()}
                  agentStatus={agentStatus()}
                  liveWork={simple() ? [] : liveWork()}
                  liveThinkingText={liveThinkingText()}
                  compacting={simple() ? false : compacting()}
                  isRetryCountdownActive={simple() ? false : isRetryCountdownActive()}
                  retryCountdownSeconds={simple() ? 0 : retryCountdownSeconds()}
                  onSend={sendMessage}
                  onAbort={abortChat}
                  threadKey={threadKey()}
                  onViewSubagent={pushSubagent}
                  mode={simple() ? 'summary' : 'full'}
                />
              </div>

              <InputArea onSend={sendMessage} threadKey={threadKey()} />
            </Show>
          </Suspense>
        </div>
      </Show>
    </>
  )
}

// §3.2 — Expanded Chat View (full-screen chat)
const ExpandedChatView: Component = () => {
  onMount(() => {
    const cleanup = initChatStore(threadKey, wsStore)
    onCleanup(() => cleanup?.())
  })

  const messages = createMemo((): ChatMessage[] =>
    turns().map((t) => ({
      turn: t,
      pending: t.pending
    }))
  )
  const displayMessages = createMemo((): ChatMessage[] => (showSimpleView() ? summaryMessages() : messages()))
  const simple = () => showSimpleView()

  return (
    <div class="flex h-full flex-col" style={{ background: 'var(--c-bg)' }}>
      <Suspense fallback={<ChatSkeleton />}>
        <Show
          when={!isViewingSubagent()}
          fallback={
            <SubagentView
              navStack={subagentNavStack()}
              parentLabel={threadKey() || 'Main'}
              onBack={() => popSubagent()}
              onNavigateTo={navigateToDepth}
              onViewSubagent={pushSubagent}
            />
          }
        >
          <div
            style={{ position: 'relative', display: 'flex', 'flex-direction': 'column', flex: '1', 'min-height': '0' }}
          >
            <ChatView
              messages={displayMessages()}
              streamingHtml={simple() ? '' : streamingHtml()}
              agentStatus={agentStatus()}
              liveWork={simple() ? [] : liveWork()}
              liveThinkingText={liveThinkingText()}
              compacting={simple() ? false : compacting()}
              isRetryCountdownActive={simple() ? false : isRetryCountdownActive()}
              retryCountdownSeconds={simple() ? 0 : retryCountdownSeconds()}
              onSend={sendMessage}
              onAbort={abortChat}
              threadKey={threadKey()}
              onViewSubagent={pushSubagent}
              mode={simple() ? 'summary' : 'full'}
            />
          </div>

          <InputArea onSend={sendMessage} threadKey={threadKey()} />
        </Show>
      </Suspense>
    </div>
  )
}

// §7.3 — Mobile Chat Panel (full-screen chat for mobile)
const MobileChatPanel: Component = () => {
  onMount(() => {
    const cleanup = initChatStore(threadKey, wsStore)
    onCleanup(() => cleanup?.())
  })

  const messages = createMemo((): ChatMessage[] =>
    turns().map((t) => ({
      turn: t,
      pending: t.pending
    }))
  )
  const displayMessages = createMemo((): ChatMessage[] => (showSimpleView() ? summaryMessages() : messages()))
  const simple = () => showSimpleView()

  return (
    <div class="flex h-full flex-col">
      <Suspense fallback={<ChatSkeleton />}>
        <Show
          when={!isViewingSubagent()}
          fallback={
            <SubagentView
              navStack={subagentNavStack()}
              parentLabel={threadKey() || 'Main'}
              onBack={() => popSubagent()}
              onNavigateTo={navigateToDepth}
              onViewSubagent={pushSubagent}
            />
          }
        >
          <ChatView
            messages={displayMessages()}
            streamingHtml={simple() ? '' : streamingHtml()}
            agentStatus={agentStatus()}
            liveWork={simple() ? [] : liveWork()}
            liveThinkingText={liveThinkingText()}
            compacting={simple() ? false : compacting()}
            isRetryCountdownActive={simple() ? false : isRetryCountdownActive()}
            retryCountdownSeconds={simple() ? 0 : retryCountdownSeconds()}
            onSend={sendMessage}
            onAbort={abortChat}
            threadKey={threadKey()}
            onViewSubagent={pushSubagent}
            mode={simple() ? 'summary' : 'full'}
          />

          <InputArea onSend={sendMessage} threadKey={threadKey()} />
        </Show>
      </Suspense>
    </div>
  )
}

// §7.3 — Mobile Workspace with swipeable tab strip
const MobileWorkspace: Component = () => {
  const [dropdownOpen, setDropdownOpen] = createSignal(false)
  let touchStartX = 0
  let touchStartY = 0
  let isHorizontalSwipe = false

  const handleTouchStart = (e: TouchEvent) => {
    touchStartX = e.touches[0].clientX
    touchStartY = e.touches[0].clientY
    isHorizontalSwipe = false
  }

  const handleTouchMove = (e: TouchEvent) => {
    const dx = Math.abs(e.touches[0].clientX - touchStartX)
    const dy = Math.abs(e.touches[0].clientY - touchStartY)
    if (dx > 10 && dx > dy * 1.5) {
      isHorizontalSwipe = true
      e.preventDefault()
    }
  }

  const handleTouchEnd = (e: TouchEvent) => {
    const dx = e.changedTouches[0].clientX - touchStartX
    if (isHorizontalSwipe && Math.abs(dx) > 50) {
      swipeMobileTab(dx < 0 ? 'left' : 'right')
    }
  }

  const currentLabel = () => MOBILE_TAB_ORDER.find((t) => t.key === activeMobileTab())?.label ?? 'Files'

  return (
    <div class="flex h-full flex-col" style={{ background: 'var(--c-bg)' }}>
      <div
        class="relative flex items-center border-b px-3 py-2"
        style={{ 'border-color': 'var(--c-border)' }}
        ref={(el: HTMLDivElement) => {
          onMount(() => {
            el.addEventListener('touchstart', handleTouchStart, { passive: true })
            el.addEventListener('touchmove', handleTouchMove, { passive: false })
            el.addEventListener('touchend', handleTouchEnd, { passive: true })
            onCleanup(() => {
              el.removeEventListener('touchstart', handleTouchStart)
              el.removeEventListener('touchmove', handleTouchMove)
              el.removeEventListener('touchend', handleTouchEnd)
            })
          })
        }}
      >
        <button
          class="text-sm font-medium"
          style={{ color: 'var(--c-text-heading)' }}
          onClick={() => setDropdownOpen(!dropdownOpen())}
        >
          {currentLabel()} ▾
        </button>
        <Show when={dropdownOpen()}>
          <div
            class="absolute top-full left-0 z-50 w-48 border shadow-lg"
            style={{ background: 'var(--c-bg-raised)', 'border-color': 'var(--c-border)' }}
          >
            <For each={MOBILE_TAB_ORDER}>
              {(tab) => (
                <button
                  class="block w-full px-3 py-2 text-left text-sm transition-colors"
                  style={{
                    background: activeMobileTab() === tab.key ? 'var(--c-accent)' : 'transparent',
                    color: 'var(--c-text)'
                  }}
                  onClick={() => {
                    setActiveMobileTab(tab.key)
                    setDropdownOpen(false)
                  }}
                >
                  {tab.label}
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>
      <div class="flex-1 overflow-auto">
        <Switch>
          <Match when={activeMobileTab() === 'files'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <FilePanel />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'git'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <GitPanel />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'diff'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <DiffContentPanel />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'planning'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <PlanningPanel />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'planning-dag' && activeWorkspace()}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <PlanningDAGView orgId={activeWorkspace()!.orgId} />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'notifications'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <NotificationsPanel />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'terminal'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <TerminalPanel />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'recordings'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <RecordingsPanel />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'meetings'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <MeetingsPanel />
            </Suspense>
          </Match>
          <Match when={activeMobileTab() === 'logs'}>
            <Suspense
              fallback={
                <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                  Loading...
                </p>
              }
            >
              <LogsPanel />
            </Suspense>
          </Match>
        </Switch>
      </div>
    </div>
  )
}

// Main Workspace View
const WorkspaceView: Component = () => {
  const desktop = createDesktopLayout()
  // Clear subagent nav stack when thread changes
  createEffect(() => {
    threadKey() // track dependency
    setSubagentNavStack([])
  })
  const sidebarResize = createResizeHandle({
    getWidth: sidebarWidth,
    setWidth: setSidebarWidth,
    minWidth: SIDEBAR_MIN_WIDTH,
    maxWidth: SIDEBAR_MAX_WIDTH,
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    snapThreshold: SIDEBAR_SNAP_THRESHOLD,
    collapsed: sidebarCollapsed,
    setCollapsed: setSidebarCollapsed,
    side: 'left'
  })

  const handleKeydown = (e: KeyboardEvent) => {
    // Only register keyboard shortcuts on desktop
    if (window.innerWidth < 768) return
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'E') {
      e.preventDefault()
      toggleChatExpanded()
    }
  }

  createEffect(() => {
    if (typeof document !== 'undefined') {
      document.addEventListener('keydown', handleKeydown)
    }
    onCleanup(() => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('keydown', handleKeydown)
      }
    })
  })

  return (
    <div class="flex h-full flex-col" style={{ background: 'var(--c-bg)' }}>
      {/* One layout is mounted: the mobile one below 768px, the desktop one from 768px up. Hiding the other with
          CSS kept both mounted, so every panel in it (files, git, diff) fetched and polled twice. */}
      <Show
        when={desktop()}
        fallback={
          <div class="flex h-full flex-col">
            <Show when={chatExpanded()} fallback={<MobileWorkspace />}>
              <MobileChatPanel />
            </Show>
          </div>
        }
      >
        <div class="flex h-full flex-col">
          {chatExpanded() ? (
            <ExpandedChatView />
          ) : (
            <div class="relative flex flex-1 overflow-hidden">
              {/* Sidebar reopen button */}
              <Show when={sidebarCollapsed()}>
                <ReopenButton
                  side="left"
                  onClick={() => {
                    setSidebarCollapsed(false)
                    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
                  }}
                />
              </Show>

              {/* §3.1 — Sidebar */}
              <Show when={!sidebarCollapsed()}>
                <div
                  class="flex flex-col border-r"
                  style={{
                    width: `${sidebarWidth()}px`,
                    'min-width': `${SIDEBAR_MIN_WIDTH}px`,
                    'max-width': `${SIDEBAR_MAX_WIDTH}px`,
                    'border-color': 'var(--c-border)',
                    background: 'var(--c-bg-raised)',
                    transition: sidebarResize.dragging() ? 'none' : 'width 200ms ease',
                    'flex-shrink': '0'
                  }}
                >
                  <SidebarTabBar />
                  <SidebarContent />
                </div>
              </Show>

              {/* Sidebar resize divider */}
              <ResizeDivider
                dragging={sidebarResize.dragging()}
                hovered={sidebarResize.hovered()}
                onMouseDown={sidebarResize.onMouseDown}
                onMouseEnter={() => sidebarResize.setHovered(true)}
                onMouseLeave={() => sidebarResize.setHovered(false)}
              />

              {/* §3.1 — Main Content with file tabs */}
              <MainContentArea />

              {/* §3.5 — Chat panel (right side, resizable) */}
              <ChatPanel />

              {/* Chat reopen button when collapsed */}
              <Show when={chatCollapsed()}>
                <ReopenButton
                  side="right"
                  onClick={() => {
                    setChatCollapsed(false)
                    setChatPanelWidth(CHAT_PANEL_DEFAULT_WIDTH)
                  }}
                />
              </Show>
            </div>
          )}
        </div>
      </Show>
    </div>
  )
}

export default WorkspaceView
