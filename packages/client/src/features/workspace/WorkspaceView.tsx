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
import { TabIcon, TabPanel } from './TabPanel.js'
import {
  activeSidebarTab,
  setActiveSidebarTab,
  sidebarCollapsed,
  setSidebarCollapsed,
  sidebarWidth,
  setSidebarWidth,
  SIDEBAR_TABS,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_SNAP_THRESHOLD,
  activeMobileTab,
  setActiveMobileTab,
  swipeMobileTab,
  MOBILE_TAB_ORDER,
  mainContentView,
  issueDetailParams,
  activeWorkspace
} from './store.js'
import { ChatSplit } from './ChatSplit.js'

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

// Lazy-loaded main content panels (the sidebar and phone tab panels come from the tab registry)
const FilePanel = lazy(() => import('./panels/FilePanel.js'))
const DiffContentPanel = lazy(() =>
  import('../../features/diff/DiffContentPanel.js').then((m) => ({ default: m.DiffContentPanel }))
)
const PlanningDAGView = lazy(() => import('./panels/PlanningDAGView.js'))
const IssueDetailView = lazy(() => import('./panels/IssueDetailView.js'))
const DraftEditPanel = lazy(() => import('../../features/drafts/DraftEditPanel.js'))

// §3.3 — Sidebar Tab Bar
const SidebarTabBar: Component = () => {
  return (
    <div class="flex flex-wrap gap-1 border-b px-2 py-1.5" style={{ 'border-color': 'var(--c-border)' }}>
      {SIDEBAR_TABS.map((tab) => (
        <button
          class="flex items-center gap-1 rounded px-2 py-1.5 text-xs transition-colors"
          style={{
            background: activeSidebarTab() === tab.key ? 'var(--c-accent)' : 'transparent',
            color: activeSidebarTab() === tab.key ? 'var(--c-text)' : 'var(--c-text-muted)'
          }}
          onClick={() => setActiveSidebarTab(tab.key)}
          title={tab.label}
        >
          <TabIcon icon={tab.icon} class="h-3.5 w-3.5" />
          <span>{tab.label}</span>
        </button>
      ))}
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
        <TabPanel id={activeSidebarTab()} layout="desktop" />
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

// The sidebar's resize handle. The workspace/chat divider is ChatSplit's.
function createResizeHandle(opts: {
  setWidth: (w: number) => void
  minWidth: number
  maxWidth: number
  defaultWidth: number
  snapThreshold: number
  collapsed: () => boolean
  setCollapsed: (v: boolean) => void
}) {
  const [dragging, setDragging] = createSignal(false)
  const [hovered, setHovered] = createSignal(false)

  const onMouseDown = (e: MouseEvent) => {
    e.preventDefault()
    setDragging(true)
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'

    const onMouseMove = (e: MouseEvent) => {
      const rawWidth = e.clientX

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

// Small toggle button to reopen the collapsed sidebar
const SidebarReopenButton: Component<{ onClick: () => void }> = (props) => {
  return (
    <button
      style={{
        position: 'absolute',
        top: '50%',
        transform: 'translateY(-50%)',
        left: '0',
        width: '16px',
        height: '48px',
        background: 'var(--c-bg-raised)',
        border: '1px solid var(--c-border)',
        'border-radius': '0 4px 4px 0',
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
      title="Show sidebar"
    >
      ›
    </button>
  )
}

// §3.5 — The chat pane of the split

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

/** Mounted once per layout and kept while the pane is closed, so the draft and the scroll position stay. */
const ChatPane: Component = () => {
  // Init chat store for the active thread
  onMount(() => {
    const cleanup = initChatStore(threadKey, wsStore)
    onCleanup(() => cleanup?.())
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
    <div class="flex min-h-0 flex-1 flex-col" style={{ background: 'var(--c-bg)' }}>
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
          <div class="relative flex min-h-0 flex-1 flex-col">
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
    <div class="flex h-full flex-col overflow-hidden" style={{ background: 'var(--c-bg)' }}>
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
      </div>
      <div class="relative flex min-h-0 flex-1 flex-col">
        {/* Over the panel and no taller than it, so a short pane scrolls the list instead of cutting it off. */}
        <Show when={dropdownOpen()}>
          <div
            class="absolute top-0 left-0 z-50 max-h-full w-48 overflow-y-auto border shadow-lg"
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
        <div class="flex-1 overflow-auto">
          <Suspense
            fallback={
              <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
                Loading...
              </p>
            }
          >
            <TabPanel id={activeMobileTab()} layout="phone" />
          </Suspense>
        </div>
      </div>
    </div>
  )
}

// §3.1 — The desktop workspace: sidebar and main content, left of the chat
const DesktopWorkspace: Component = () => {
  const sidebarResize = createResizeHandle({
    setWidth: setSidebarWidth,
    minWidth: SIDEBAR_MIN_WIDTH,
    maxWidth: SIDEBAR_MAX_WIDTH,
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    snapThreshold: SIDEBAR_SNAP_THRESHOLD,
    collapsed: sidebarCollapsed,
    setCollapsed: setSidebarCollapsed
  })

  return (
    <div class="relative flex h-full overflow-hidden">
      {/* Sidebar reopen button */}
      <Show when={sidebarCollapsed()}>
        <SidebarReopenButton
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

  return (
    <div class="flex h-full flex-col" style={{ background: 'var(--c-bg)' }}>
      {/* One layout is mounted: the mobile one below 768px, the desktop one from 768px up. Hiding the other with
          CSS kept both mounted, so every panel in it (files, git, diff) fetched and polled twice. */}
      <Show when={desktop()} fallback={<ChatSplit axis="y" workspace={MobileWorkspace} chat={ChatPane} />}>
        <ChatSplit axis="x" workspace={DesktopWorkspace} chat={ChatPane} />
      </Show>
    </div>
  )
}

export default WorkspaceView
