// Agent context view — the agent-wide views behind the ⬡ icon: Overview
// (dashboard), Forge and System. The presence thread opens in the
// workspace like any other thread; settings live in the header's Service
// Health popover.

import { Switch, Match, lazy, Suspense } from 'solid-js'
import { activeAgentTab } from '../nav/store.js'
import { goalsAvailable } from '../goals/goals-api.js'

// Lazy-loaded tabs
const DashboardView = lazy(() => import('../dashboard/DashboardView.js'))
const ForgeView = lazy(() => import('../forge/ForgeView.js'))
const SystemView = lazy(() => import('../system/SystemView.js'))
const GoalsView = lazy(() => import('../goals/GoalsView.js'))

export default function AgentView() {
  return (
    <div class="flex h-full flex-col" style={{ background: 'var(--c-bg)' }}>
      <Suspense>
        <Switch>
          {/* A bookmark to the Goals tab on a server without the goal routes opens the Overview. */}
          <Match when={activeAgentTab() === 'overview' || (activeAgentTab() === 'goals' && goalsAvailable() === false)}>
            <DashboardView />
          </Match>
          <Match when={activeAgentTab() === 'forge'}>
            <ForgeView />
          </Match>
          <Match when={activeAgentTab() === 'goals' && goalsAvailable() === true}>
            <GoalsView />
          </Match>
          <Match when={activeAgentTab() === 'system'}>
            <SystemView />
          </Match>
        </Switch>
      </Suspense>
    </div>
  )
}
