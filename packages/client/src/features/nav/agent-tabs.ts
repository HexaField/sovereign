// The agent view's tab bar. Goals is there only where the server has the goal routes (`goals.enabled`).

import type { AgentTab } from './store.js'

export const agentTabs = (goalsAvailable: boolean): Array<{ tab: AgentTab; label: string }> => [
  { tab: 'overview', label: 'Overview' },
  { tab: 'forge', label: 'Forge' },
  ...(goalsAvailable ? [{ tab: 'goals' as const, label: 'Goals' }] : []),
  { tab: 'system', label: 'System' }
]
