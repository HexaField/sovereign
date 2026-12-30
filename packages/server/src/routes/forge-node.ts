// Where a thread's PR or issue sits in the Forge: its node id and the membrane to ask it in. The one rule
// GET /api/threads/:id/review (thread-review.ts) and GET /api/threads/:id/items (thread-items.ts) both use.
//
// The node id is the refKey of the item as a work-graph sync caches it, so an item no sync holds yet has none.
// The membrane is the item's task's, else the thread's.

import { refKey, type Change, type ForgeIssue } from '@sovereign/core'
import type { OwnedItem } from '@sovereign/tasks'

export interface ForgeNodeDeps {
  /** The cached change of a PR; undefined when no sync holds it yet. */
  changeOf: (repo: string, number: number) => Change | undefined
  /** The cached issue; undefined when no sync holds it yet. Unset: issues have no node. */
  issueOf?: (repo: string, number: number) => ForgeIssue | undefined
  /** The membrane the item's task lives in, else the thread's; null when neither has one. */
  membraneOf: (taskId: string, threadId: string) => Promise<string | null>
}

export interface ForgeNodeRef {
  /** The item's Forge node; null while no sync holds it. */
  nodeId: string | null
  membrane: string | null
}

export async function forgeNodeOf(
  deps: ForgeNodeDeps,
  item: Pick<OwnedItem, 'taskId' | 'kind' | 'repo' | 'number'>,
  threadId: string
): Promise<ForgeNodeRef> {
  const cached = item.kind === 'pr' ? deps.changeOf(item.repo, item.number) : deps.issueOf?.(item.repo, item.number)
  return { nodeId: cached ? refKey(cached.ref) : null, membrane: await deps.membraneOf(item.taskId, threadId) }
}
