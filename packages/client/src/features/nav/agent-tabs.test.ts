import { describe, expect, it } from 'vitest'
import { agentTabs } from './agent-tabs.js'

describe('agentTabs', () => {
  it('has no Goals tab where the server has no goal routes', () => {
    expect(agentTabs(false).map((t) => t.tab)).toEqual(['overview', 'forge', 'system'])
  })
  it('puts Goals after Forge where the server has them', () => {
    expect(agentTabs(true).map((t) => [t.tab, t.label])).toEqual([
      ['overview', 'Overview'],
      ['forge', 'Forge'],
      ['goals', 'Goals'],
      ['system', 'System']
    ])
  })
})
