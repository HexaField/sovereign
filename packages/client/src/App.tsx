import { createEffect, lazy, onCleanup, onMount, Suspense } from 'solid-js'
import { apiFetch } from './lib/api.js'
import type { ThreadInfo } from '@sovereign/core'
import './app.css'

// Nav store
import { activeView, initNavStore, setActiveView, setActiveAgentTab, setActiveSystemTab } from './features/nav/store.js'

// Identity
import { loadIdentity } from './lib/identity.js'

// Theme — must load eagerly so the stored theme class applies on startup
import './features/theme/store.js'

// Workspace auto-init
import {
  activeWorkspace,
  autoSelectProject,
  showWorkspace,
  setMainContentView,
  setActiveMobileTab,
  syncWorkspaceForThread,
  restoreWorkspaceForThread
} from './features/workspace/store.js'
import { initOpenFiles, openFromOutside, threadFiles } from './features/workspace/open-files.js'

// WS + connection stores
import { wsStore } from './ws/index.js'
import { pageTitle } from './lib/page-title.js'
import { initTtsPlayer } from './features/voice/tts-player.js'
import { initDeviceMuteStore } from './features/voice/device-mute-store.js'
import { initRemoteDictation } from './features/voice/remote-dictation.js'
import { initConnectionStore, setConnectionStatus } from './features/connection/store.js'
import { initThreadStore, threadKey, threads, threadPrimaryWorkspace } from './features/threads/store.js'
import { initPresence } from './features/threads/presence.js'
import { initModelLocks } from './features/threads/model-lock.js'
import { TakeOverDialog } from './features/threads/ModelLock.js'
import { loadMutes } from './features/threads/mute-store.js'
import { initChatStore } from './features/chat/store.js'
import { initSummaryStore } from './features/chat/summary-store.js'
import { initSimpleConversationStore } from './features/chat/simple-conversation-store.js'
import { initTtsOverrideStore } from './features/chat/tts-override-store.js'
import { initCronResultsStore } from './features/crons/CronResultsBanner.js'
import { hasDeviceName, initDeviceNameSync } from './features/settings/device-name.js'

// Global keyboard shortcuts
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts.js'

// Components
import { Header } from './features/nav/Header.js'
import { QuickSwitchModal } from './features/threads/QuickSwitchModal.js'
import { FileQuickOpen } from './features/workspace/FileQuickOpen.js'

// Lazy-loaded views
const WorkspaceView = lazy(() => import('./features/workspace/WorkspaceView.js'))
const AgentView = lazy(() => import('./features/agent/AgentView.js'))

export default function App() {
  const cleanups: Array<() => void> = []

  useKeyboardShortcuts()

  onMount(() => {
    loadIdentity()
    autoSelectProject()
    cleanups.push(initNavStore())

    // Set actual viewport height as CSS variable (handles Android nav bar)
    const updateVh = () => {
      const vh = window.visualViewport?.height ?? window.innerHeight
      document.documentElement.style.setProperty('--app-height', `${vh}px`)
    }
    updateVh()
    window.visualViewport?.addEventListener('resize', updateVh)
    window.addEventListener('resize', updateVh)
    cleanups.push(() => {
      window.visualViewport?.removeEventListener('resize', updateVh)
      window.removeEventListener('resize', updateVh)
    })

    const cleanupConnection = initConnectionStore(wsStore)
    cleanups.push(cleanupConnection)

    // Device naming — announce the stored name on every WS connect/
    // reconnect, and open System → Devices on first launch so the user
    // names the device before voice replies need it.
    cleanups.push(initDeviceNameSync())
    if (!hasDeviceName()) {
      setActiveSystemTab('devices')
      setActiveAgentTab('system')
      setActiveView('agent')
    }

    // Voice TTS playback — listens for voice.tts.audio JSON messages
    const cleanupTts = initTtsPlayer(wsStore)
    cleanups.push(cleanupTts)
    // This device's speech mute, as the server holds it
    cleanups.push(initDeviceMuteStore(wsStore))
    // Live text from a voice node's push-to-talk, as a draft in the presence thread
    cleanups.push(initRemoteDictation(wsStore))

    const cleanupThreads = initThreadStore(wsStore, activeWorkspace()?.orgId)
    cleanups.push(cleanupThreads)
    // The files each thread has open, kept in step with the user's other devices
    cleanups.push(initOpenFiles(wsStore))
    // Which thread holds each local model
    cleanups.push(initModelLocks(wsStore))

    // Tab title follows the active thread (and its renames).
    createEffect(() => {
      const key = threadKey()
      document.title = pageTitle(key ? threads().find((t) => t.id === key)?.label : undefined)
    })

    // Keep the workspace/membrane dropdown in sync with the active thread.
    let lastSyncedThreadId: string | null = null
    createEffect(() => {
      const key = threadKey()
      if (!key || key === lastSyncedThreadId) return
      lastSyncedThreadId = key
      restoreWorkspaceForThread(key)
      void threadFiles.load(key)
      const local = threads().find((t) => t.id === key)
      const applyFrom = (t: ThreadInfo): void => {
        const target = threadPrimaryWorkspace(t) ?? '_global'
        if (target !== activeWorkspace()?.orgId) syncWorkspaceForThread(target)
      }
      if (local) {
        applyFrom(local)
        return
      }
      apiFetch(`/api/threads/${encodeURIComponent(key)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { thread?: ThreadInfo } | null) => {
          if (data?.thread && threadKey() === key) applyFrom(data.thread)
        })
        .catch(() => {})
    })

    // Init chat store at app level so agent/hex and workspace chat have data.
    const cleanupChat = initChatStore(threadKey, wsStore)
    if (cleanupChat) cleanups.push(cleanupChat)

    const cleanupCronResults = initCronResultsStore(wsStore)
    cleanups.push(cleanupCronResults)

    const cleanupPresence = initPresence(threadKey, wsStore)
    cleanups.push(cleanupPresence)

    const cleanupSummary = initSummaryStore(wsStore, threadKey)
    cleanups.push(cleanupSummary)

    const cleanupSimpleConversation = initSimpleConversationStore(wsStore, threadKey)
    cleanups.push(cleanupSimpleConversation)

    // TTS override — "Speak every reply" in the thread actions menu
    const cleanupTtsOverride = initTtsOverrideStore(wsStore)
    cleanups.push(cleanupTtsOverride)

    void loadMutes()

    // Listen for sovereign:open-file events from file chips and quick open
    const handleOpenFile = (e: Event) => {
      const { path } = (e as CustomEvent).detail
      showWorkspace()
      setMainContentView('files')
      setActiveMobileTab('files')
      setActiveView('workspace')
      void openFromOutside(path)
    }
    window.addEventListener('sovereign:open-file', handleOpenFile)
    cleanups.push(() => window.removeEventListener('sovereign:open-file', handleOpenFile))

    const checkInterval = setInterval(() => {
      setConnectionStatus(wsStore.connected() ? 'connected' : 'disconnected')
    }, 1000)

    cleanups.push(() => {
      clearInterval(checkInterval)
      wsStore.close()
    })
  })

  onCleanup(() => {
    cleanups.forEach((fn) => fn())
  })

  return (
    <div
      class="flex flex-col overflow-hidden"
      style={{
        height: 'var(--app-height, 100dvh)',
        background: 'var(--c-bg)',
        color: 'var(--c-text)',
        'font-family': 'var(--c-font)'
      }}
    >
      <Header />

      <main class="relative flex-1 overflow-hidden">
        <div class="absolute inset-0" style={{ display: activeView() === 'workspace' ? '' : 'none' }}>
          <Suspense>
            <WorkspaceView />
          </Suspense>
        </div>
        <div class="absolute inset-0" style={{ display: activeView() === 'agent' ? '' : 'none' }}>
          <Suspense>
            <AgentView />
          </Suspense>
        </div>
      </main>

      <QuickSwitchModal />
      <FileQuickOpen />
      <TakeOverDialog />
    </div>
  )
}
