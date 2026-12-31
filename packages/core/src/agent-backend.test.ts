import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORTS,
  harnessNameForBackendKind,
  threadBackendKindFor
} from './agent-backend'

describe('reasoning effort', () => {
  it('starts new threads at medium, one of the levels the backend offers', () => {
    expect(DEFAULT_REASONING_EFFORT).toBe('medium')
    expect(REASONING_EFFORTS).toContain(DEFAULT_REASONING_EFFORT)
  })
})

describe('threadBackendKindFor', () => {
  it('maps the built-in adapters, the ACP-capable ones to acp, and the rest to null', () => {
    expect(threadBackendKindFor({ adapter: 'claude' })).toBe('claude-code')
    expect(threadBackendKindFor({ adapter: 'local-llm' })).toBe('local-llm')
    expect(threadBackendKindFor({ adapter: 'devin' })).toBe('acp')
    expect(threadBackendKindFor({ adapter: 'codex' })).toBeNull()
    expect(threadBackendKindFor({ adapter: 'opencode' })).toBe('acp')
    expect(threadBackendKindFor({ adapter: 'pi' })).toBe('acp')
    expect(threadBackendKindFor({ adapter: 'grok' })).toBe('acp')
    expect(threadBackendKindFor({ adapter: 'antigravity' })).toBe('acp')
    expect(threadBackendKindFor(null)).toBeNull()
    expect(threadBackendKindFor(undefined)).toBeNull()
  })
})

describe('harnessNameForBackendKind', () => {
  const profiles = {
    claude: { adapter: 'claude' },
    dev: { adapter: 'devin' },
    pi: { adapter: 'pi' }
  }

  it('reads the acp kind back through a configured ACP-capable profile, not a fixed name', () => {
    expect(harnessNameForBackendKind('acp', profiles)).toBe('dev')
    expect(harnessNameForBackendKind('acp', { claude: { adapter: 'claude' } })).toBeUndefined()
  })
})
