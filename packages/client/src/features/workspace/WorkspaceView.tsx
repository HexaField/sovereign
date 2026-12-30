import { createSignal, createEffect, onCleanup, Show, lazy, onMount, Suspense, createMemo } from 'solid-js'
import type { Component } from 'solid-js'
import { setWorkspaceView, workspaceView } from './store.js'
import { ChatSplit } from './ChatSplit.js'
import { ViewPicker } from './ViewPicker.js'
import { PhoneHeaderContent } from '../review/PhoneHeader.js'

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
  initChatStore,
  serverQueue,
  outgoing,
  historyState,
  reloadHistory
} from '../chat/store.js'
import { paneMessages } from '../chat/pane-messages.js'
import { OPEN_SETTINGS_EVENT } from '../chat/ChatSettings.js'
import { BlockedBanner } from '../threads/ModelLock.js'
import { switchThread, threadKey, threads as storeThreads } from '../threads/store.js'
import { setActiveView } from '../nav/store.js'
import { closeWorkCard, workCard } from '../forge/work-card.js'
import { openThreadWork } from '../forge/thread-panel.js'
import { createNarrow } from '../forge/mobile.js'
import { createDesktopLayout } from '../../lib/media-query.js'
import { wsStore } from '../../ws/index.js'
import { draftsStore } from '../drafts/index.js'
import {
  showSimpleView,
  simpleConversationEntries,
  simpleConversationLoading
} from '../chat/simple-conversation-store.js'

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

// Lazy-loaded views
const FilePanel = lazy(() => import('./panels/FilePanel.js'))
const ReviewView = lazy(() => import('../review/ReviewView.js').then((m) => ({ default: m.ReviewView })))
const DraftEditPanel = lazy(() => import('../../features/drafts/DraftEditPanel.js'))
const WorkCard = lazy(() => import('../forge/WorkCard.js'))

const Loading: Component = () => (
  <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
    Loading...
  </p>
)

// The view shown: the file view, or the review. A draft being edited takes the file view's place; on a desktop it
// gets a slim row with the view picker, since the file view's header (which holds the picker) is not shown.
// The file view and the review carry the picker in their own header rows. A Work item's Forge card (opened from
// the thread panel's Work tab, `workCard`) takes the place of either while its thread is open; its own header row
// holds the picker, and choosing a view there closes it.
const MainContentArea: Component = () => {
  const desktop = createDesktopLayout()
  const narrow = createNarrow()
  const card = createMemo(() => {
    const open = workCard()
    return open && open.threadId === threadKey() ? open : null
  })
  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden" style={{ background: 'var(--c-bg)' }}>
      <Show
        when={card()?.item.taskId}
        keyed
        fallback={
          <Show
            when={workspaceView() === 'review'}
            fallback={
              <Suspense fallback={<Loading />}>
                <Show when={draftsStore.selectedDraftId()} fallback={<FilePanel />}>
                  <Show when={desktop()}>
                    <div
                      class="flex h-10 shrink-0 items-center justify-end border-b"
                      style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
                      data-testid="draft-header"
                    >
                      <ViewPicker align="right" onSelect={setWorkspaceView} />
                    </div>
                  </Show>
                  <DraftEditPanel />
                </Show>
              </Suspense>
            }
          >
            <Suspense fallback={<Loading />}>
              <ReviewView />
            </Suspense>
          </Show>
        }
      >
        <Suspense fallback={<Loading />}>
          <Show when={card()}>
            {(open) => (
              <WorkCard
                threadId={open().threadId}
                item={open().item}
                threads={() => storeThreads()}
                narrow={narrow()}
                desktop={desktop()}
                onBack={() => {
                  closeWorkCard()
                  openThreadWork()
                }}
                onClose={closeWorkCard}
                onSelectView={(view) => {
                  closeWorkCard()
                  setWorkspaceView(view)
                }}
                onOpenThread={(id) => {
                  closeWorkCard()
                  if (id === threadKey()) return
                  setActiveView('workspace')
                  switchThread(id)
                }}
              />
            )}
          </Show>
        </Suspense>
      </Show>
    </div>
  )
}

// §3.5 — The chat pane of the split

/** Mounted once per layout and kept while the pane is closed, so the draft and the scroll position stay. */
const ChatPane: Component = () => {
  // Init chat store for the active thread
  onMount(() => {
    const cleanup = initChatStore(threadKey, wsStore)
    onCleanup(() => cleanup?.())
  })

  // The conversation (or its simple view), then the user's messages the server does not show yet.
  const pane = createMemo(() =>
    paneMessages({
      turns: turns(),
      queue: serverQueue(),
      outgoing: outgoing(),
      threadKey: threadKey(),
      historyState: historyState(),
      simple: showSimpleView(),
      simpleEntries: simpleConversationEntries(),
      simpleLoading: simpleConversationLoading()
    })
  )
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
              messages={pane().messages}
              historyState={pane().historyState}
              onRetryHistory={reloadHistory}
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

          <BlockedBanner
            threadId={threadKey()}
            onChangeModel={() => window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT))}
          />
          <InputArea onSend={sendMessage} threadKey={threadKey()} />
        </Show>
      </Suspense>
    </div>
  )
}

/** A Work card is open for the open thread: it takes the view's place with its own header row. */
const openCardHere = (): boolean => workCard()?.threadId === threadKey()

// §7.3 — Mobile workspace: one view at a time. The file view carries the view picker in its file drawer, so it
// starts at the top of the pane; the review gets a row with the picker. A Work card brings its own row.
const MobileWorkspace: Component = () => (
  <div class="relative flex h-full flex-col overflow-hidden" style={{ background: 'var(--c-bg)' }}>
    <Show when={workspaceView() !== 'files' && !openCardHere()}>
      <div
        class="flex h-10 shrink-0 items-center border-b"
        style={{ 'border-color': 'var(--c-border)' }}
        data-testid="view-row"
      >
        <ViewPicker align="left" onSelect={setWorkspaceView} />
        <PhoneHeaderContent />
      </div>
    </Show>
    <MainContentArea />
  </div>
)

// §3.1 — The desktop workspace, left of the chat: the file view or the review, each with its own header row that
// ends in the view picker
const DesktopWorkspace: Component = () => (
  <div class="relative flex h-full flex-col overflow-hidden">
    <MainContentArea />
  </div>
)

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
