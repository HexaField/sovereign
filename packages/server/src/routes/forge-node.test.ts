import { describe, expect, it } from 'vitest'
import type { Change, ForgeIssue } from '@sovereign/core'
import { forgeNodeOf, type ForgeNodeDeps } from './forge-node.js'

const ref = (kind: 'change' | 'issue', id: string) => ({
  forge: 'github',
  host: 'github.com',
  repo: 'o/r',
  kind,
  id
})

const deps = (over: Partial<ForgeNodeDeps> = {}): ForgeNodeDeps => ({
  changeOf: (_repo, n) => (n === 7 ? ({ ref: ref('change', '7') } as Change) : undefined),
  issueOf: (_repo, n) => (n === 9 ? ({ ref: ref('issue', '9') } as ForgeIssue) : undefined),
  membraneOf: async (taskId) => (taskId === 'task://t' ? 'acme' : null),
  ...over
})

describe('forgeNodeOf', () => {
  it('finds a PR among cached changes and an issue among cached issues', async () => {
    const pr = await forgeNodeOf(deps(), { taskId: 'task://t', kind: 'pr', repo: 'o/r', number: 7 }, 'th')
    expect(pr).toEqual({ nodeId: 'github:github.com/o/r#7', membrane: 'acme' })
    const issue = await forgeNodeOf(deps(), { taskId: 'task://t', kind: 'issue', repo: 'o/r', number: 9 }, 'th')
    expect(issue.nodeId).toBe('github:github.com/o/r#9')
    // A PR number is never looked up as an issue, nor an issue as a change
    expect((await forgeNodeOf(deps(), { taskId: 'task://t', kind: 'pr', repo: 'o/r', number: 9 }, 'th')).nodeId).toBe(
      null
    )
    expect(
      (await forgeNodeOf(deps(), { taskId: 'task://t', kind: 'issue', repo: 'o/r', number: 7 }, 'th')).nodeId
    ).toBe(null)
  })

  it('has no node while no sync holds the item, or for issues without issueOf, and keeps the membrane', async () => {
    const none = await forgeNodeOf(
      deps({ issueOf: undefined }),
      { taskId: 'task://x', kind: 'issue', repo: 'o/r', number: 9 },
      'th'
    )
    expect(none).toEqual({ nodeId: null, membrane: null })
  })
})
