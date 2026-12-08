// A thread's own decisions: the ones addressed to it, gathered from every
// membrane (a decision can sit in a membrane other than its thread's).

import type { Decision } from '@sovereign/core'
import { openCount } from './decisions-model.js'

/** Every decision (open and resolved) addressed to the thread, newest first. */
export const decisionsOfThread = (all: Decision[], threadId: string | null | undefined): Decision[] =>
  threadId ? all.filter((d) => d.threadId === threadId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) : []

/** How many open decisions wait on the thread. */
export const openCountForThread = (all: Decision[], threadId: string | null | undefined): number =>
  openCount(decisionsOfThread(all, threadId))
