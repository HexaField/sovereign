import { describe, expect, it } from 'vitest'
import type { Decision } from '@sovereign/core'
import { decisionsOfThread, openCountForThread } from './thread-decisions-model.js'

const d = (id: string, membrane: string, over: Partial<Decision> = {}): Decision => ({
  id,
  membrane,
  question: id,
  status: 'open',
  createdAt: `2026-01-0${id.length}T00:00:00Z`,
  ...over
})

const ALL: Decision[] = [
  d('a', 'm1', { threadId: 't1' }),
  d('bb', 'm2', { threadId: 't1' }),
  d('ccc', 'm1', { threadId: 't1', status: 'resolved' }),
  d('dddd', 'm1', { threadId: 't2' }),
  d('eeeee', 'm1')
]

describe('a thread’s decisions', () => {
  it('counts open ones across membranes, for that thread only', () => {
    expect(openCountForThread(ALL, 't1')).toBe(2)
    expect(openCountForThread(ALL, 't2')).toBe(1)
    expect(openCountForThread(ALL, 'none')).toBe(0)
    expect(openCountForThread(ALL, null)).toBe(0)
  })

  it('lists open and resolved, newest first', () => {
    expect(decisionsOfThread(ALL, 't1').map((x) => x.id)).toEqual(['ccc', 'bb', 'a'])
  })
})
