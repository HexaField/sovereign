import { createSignal, createEffect, onCleanup, For, Show, lazy, onMount, Suspense, createMemo } from 'solid-js'
import type { Component } from 'solid-js'
import { setWorkspaceView, workspaceView, WORKSPACE_VIEWS } from './store.js'
import { ChatSplit } from './ChatSplit.js'
import { ViewPicker } from './ViewPicker.js'
import { HorizonSelect } from '../review/HorizonSelect.js'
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
import { threadKey } from '../threads/store.js'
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

// The Files / Review switch of the desktop workspace
const ViewSwitch: Component = () => (
  <div
    class="flex h-9 shrink-0 items-center gap-1 border-b px-2"
    style={{ 'border-color': 'var(--c-border)', background: 'var(--c-bg-raised)' }}
    role="tablist"
    data-testid="view-switch"
  >
    <For each={WORKSPACE_VIEWS}>
      {(view) => (
        <button
          class="cursor-pointer rounded px-3 py-1 text-xs transition-colors"
          style={{
            background: workspaceView() === view.key ? 'var(--c-accent)' : 'transparent',
            color: workspaceView() === view.key ? '#fff' : 'var(--c-text-muted)'
          }}
          role="tab"
          aria-selected={workspaceView() === view.key}
          data-view={view.key}
          onClick={() => setWorkspaceView(view.key)}
        >
          {view.label}
        </button>
      )}
    </For>
    <Show when={workspaceView() === 'review'}>
      <div class="ml-auto">
        <HorizonSelect />
      </div>
    </Show>
  </div>
)

const Loading: Component = () => (
  <p class="p-4 text-xs" style={{ color: 'var(--c-text-muted)' }}>
    Loading...
  </p>
)

// The view shown: the file view, or the review. A draft being edited takes the file view's place.
const MainContentArea: Component = () => (
  <div class="flex min-h-0 flex-1 flex-col overflow-hidden" style={{ background: 'var(--c-bg)' }}>
    <Show
      when={workspaceView() === 'review'}
      fallback={
        <Suspense fallback={<Loading />}>
          <Show when={draftsStore.selectedDraftId()} fallback={<FilePanel />}>
            <DraftEditPanel />
          </Show>
        </Suspense>
      }
    >
      <Suspense fallback={<Loading />}>
        <ReviewView />
      </Suspense>
    </Show>
  </div>
)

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

// §7.3 — Mobile workspace: one view at a time. The file view carries the view picker in its file drawer, so it
// starts at the top of the pane; the review gets a row with the picker.
const MobileWorkspace: Component = () => (
  <div class="relative flex h-full flex-col overflow-hidden" style={{ background: 'var(--c-bg)' }}>
    <Show when={workspaceView() !== 'files'}>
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

// §3.1 — The desktop workspace: the Files / Review switch over the view, left of the chat
const DesktopWorkspace: Component = () => (
  <div class="relative flex h-full flex-col overflow-hidden">
    <ViewSwitch />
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
