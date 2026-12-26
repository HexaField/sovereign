import { createMemo, For, Show, Suspense, lazy, onMount, onCleanup } from 'solid-js'
import { agentIcon, agentName } from '../../lib/identity.js'
import {
  HealthPopover,
  overallHealth,
  initHealthPolling,
  healthPopoverOpen,
  setHealthPopoverOpen
} from '../connection/HealthPopover.js'
import { activeView, toggleMode, activeAgentTab, setActiveAgentTab } from '../nav/store.js'
import { threadKey } from '../threads/store.js'
import { goalsAvailable, probeGoals } from '../goals/goals-api.js'
import { agentTabs } from './agent-tabs.js'
// Not lazy: it is the org name and the thread picker, which must show from the first paint. A lazy chunk left them
// blank while it and its four dependency chunks downloaded in turn (about 20 KB of its own).
import { WorkspaceHeaderContent } from '../workspace/WorkspaceHeaderContent.js'
import { SummaryBubble } from '../chat/SummaryBubble.js'
import { TtsToggle } from '../chat/TtsToggle.js'
const ThreadDecisions = lazy(() => import('../forge/ThreadDecisions.js'))

// ── Agent-context tab bar ───────────────────────────────────────────

function AgentHeaderContent() {
  onMount(() => void probeGoals())
  return (
    <div class="scrollbar-none flex items-center gap-0.5 overflow-x-auto">
      <For each={agentTabs(goalsAvailable() === true)}>
        {(item) => {
          const active = () => activeAgentTab() === item.tab
          return (
            <button
              class="shrink-0 rounded-md px-3 py-1 text-xs font-medium transition-colors"
              style={{
                background: active() ? 'var(--c-accent)' : 'transparent',
                color: active() ? '#fff' : 'var(--c-text-muted)'
              }}
              onClick={() => setActiveAgentTab(item.tab)}
              data-testid={`agent-tab-${item.tab}`}
            >
              {item.label}
            </button>
          )
        }}
      </For>
    </div>
  )
}

// ── Main Header ─────────────────────────────────────────────────────

export function Header() {
  let healthDotRef: HTMLButtonElement | undefined

  onMount(() => {
    const cleanup = initHealthPolling()
    onCleanup(cleanup)
  })

  // The Decisions button and the summary toggle act on the open thread, which
  // only the workspace shows.
  const threadOpen = createMemo(() => activeView() === 'workspace' && !!threadKey())

  const statusStyle = createMemo(() => {
    const h = overallHealth()
    if (h === 'ok') return { background: 'rgba(74,255,138,0.1)', color: '#4aff8a' }
    if (h === 'error') return { background: 'rgba(255,74,106,0.1)', color: 'var(--c-danger)' }
    return { background: 'rgba(245,158,11,0.1)', color: 'var(--c-amber, #f59e0b)' }
  })

  const statusLabel = createMemo(() => {
    const h = overallHealth()
    if (h === 'ok') return 'all services healthy'
    if (h === 'degraded') return 'service degraded — click for details'
    return 'service error — click for details'
  })

  /** Toggle between workspace and agent modes. */
  const handleToggleMode = () => toggleMode()

  return (
    <>
      <div
        class="safe-top z-[100] flex shrink-0 items-center gap-2 px-4 py-2"
        style={{ 'border-bottom': '1px solid var(--c-border)', background: 'var(--c-bg-raised)' }}
      >
        {/* Left: Agent icon — toggles between workspace and agent modes. */}
        <button
          class="shrink-0 cursor-pointer text-xl"
          style={{ color: activeView() === 'agent' ? 'var(--c-accent)' : undefined }}
          onClick={handleToggleMode}
          title={activeView() === 'agent' ? 'Back to workspace' : `Open ${agentName()}`}
        >
          {agentIcon()}
        </button>

        {/* Center: mode-dependent header content. */}
        <div class="min-w-0 flex-1 px-2">
          <Show when={activeView() === 'workspace'}>
            <Suspense>
              <WorkspaceHeaderContent />
            </Suspense>
          </Show>
          <Show when={activeView() === 'agent'}>
            <AgentHeaderContent />
          </Show>
        </div>

        {/* Decisions + simple conversation for the open thread. */}
        <Show when={threadOpen()}>
          <Suspense>
            <ThreadDecisions />
          </Suspense>
          <SummaryBubble />
        </Show>

        {/* This device's speech mute, in every view. */}
        <TtsToggle />

        {/* Status dot */}
        <button
          ref={healthDotRef}
          class="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-all"
          style={{ background: statusStyle().background }}
          onClick={() => setHealthPopoverOpen(!healthPopoverOpen())}
          title={statusLabel()}
        >
          <span class="inline-block h-2 w-2 rounded-full" style={{ background: statusStyle().color }} />
        </button>
        <HealthPopover
          open={healthPopoverOpen()}
          onClose={() => setHealthPopoverOpen(false)}
          anchorRef={healthDotRef}
        />
      </div>
    </>
  )
}
