// Model lock: one local model on one server serves one thread at a time.
// Moving it to another thread takes an explicit take-over by the user.
// The store is `createModelLock` in @sovereign/agent-backend.

import type { AgentRoute } from './agent-route.js'
import type { ThreadInfo } from './thread.js'

export const MODEL_LOCKED_CODE = 'model_locked'

/** A model on a server that only one thread may use. */
export interface LocalModelRef {
  /** Server base URL plus model id: two providers that reach one server share it. */
  key: string
  baseUrl: string
  model: string
}

export interface ModelHolder {
  id: string
  label: string
}

/** Why a thread cannot use a model: another thread holds it. */
export interface ModelBlock {
  model: string
  holder: ModelHolder
}

/** One held model: who holds it and which threads wait for it. */
export interface ModelLockInfo {
  model: string
  baseUrl: string
  holder: ModelHolder
  blocked: ModelHolder[]
}

/** What a run uses, for a subagent that is not a thread. */
export interface ModelRun {
  adapter: string
  model: string
  endpoint?: string
}

export class ModelLockedError extends Error {
  readonly code = MODEL_LOCKED_CODE
  readonly block: ModelBlock
  constructor(block: ModelBlock) {
    super(`${block.model} is in use by ${block.holder.label} (${block.holder.id})`)
    this.name = 'ModelLockedError'
    this.block = block
  }
}

/** The body of a 409 for a held model. */
export function modelLockedBody(block: ModelBlock): { error: string; code: string } & ModelBlock {
  return { error: new ModelLockedError(block).message, code: MODEL_LOCKED_CODE, ...block }
}

export interface ModelLock {
  /** Set when another thread holds the model this thread's route uses. Changes nothing. */
  blocked(threadId: string): ModelBlock | undefined
  /** As `blocked`, for a route change: set when `next` moves the thread onto a model another thread holds. */
  blockedChange(
    threadId: string,
    next: { route?: AgentRoute; harness?: string; model?: string }
  ): ModelBlock | undefined
  /** Before a turn: throws `ModelLockedError` (and reports it on the thread) when blocked. */
  check(threadId: string): void
  /** At turn start: `check`, then the thread holds its model. */
  claim(threadId: string): void
  /** The user's confirmed take-over: the thread holds its model and the previous holder is stopped. */
  takeOver(threadId: string): Promise<void>
  /** Before a subagent run for `threadId`: throws when another thread holds its model. */
  checkRun(threadId: string | undefined, run: ModelRun): void
  list(): ModelLockInfo[]
  /** How to stop the thread that loses a model. */
  onTakeOver(stop: (previousThreadId: string) => Promise<void>): void
}

/** The thread fields that decide which model a thread uses. */
export type ModelLockThread = Pick<ThreadInfo, 'id' | 'label' | 'archived' | 'harness' | 'model' | 'route'>
