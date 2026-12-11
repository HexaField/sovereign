// The model lock as the client sees it: who holds each local model
// (`GET /api/model-locks`, then `chat.model-locks` messages) and the one
// question a take-over asks. Server contract: `ModelLock` in @sovereign/core.

import { createSignal } from 'solid-js'
import type { ModelHolder, ModelLockInfo } from '@sovereign/core'
import { apiFetch } from '../../lib/api.js'
import type { WsStore } from '../../ws/ws-store.js'

export const [modelLocks, setModelLocks] = createSignal<ModelLockInfo[]>([])

/** The local models a thread holds. */
export const modelsHeldBy = (threadId: string): string[] =>
  modelLocks()
    .filter((l) => l.holder.id === threadId)
    .map((l) => l.model)

/** The model a thread waits for, and the thread that has it. */
export function blockOf(threadId: string): { model: string; holder: ModelHolder } | undefined {
  const lock = modelLocks().find((l) => l.blocked.some((t) => t.id === threadId))
  return lock && { model: lock.model, holder: lock.holder }
}

export interface TakeOverQuestion {
  model: string
  holder: ModelHolder
  answer(yes: boolean): void
}

export const [takeOverQuestion, setTakeOverQuestion] = createSignal<TakeOverQuestion | null>(null)

/** Ask the user whether to take the model. A newer question answers an open one with no. */
export function confirmTakeOver(model: string, holder: ModelHolder): Promise<boolean> {
  takeOverQuestion()?.answer(false)
  return new Promise((resolve) => {
    const question: TakeOverQuestion = {
      model,
      holder,
      answer: (yes) => {
        if (takeOverQuestion() === question) setTakeOverQuestion(null)
        resolve(yes)
      }
    }
    setTakeOverQuestion(question)
  })
}

/**
 * Send a request the server may refuse because another thread holds the model.
 * Then ask, and on yes send it again with the take-over flag.
 * Null = the user said no.
 */
export async function withTakeOver(send: (takeOver: boolean) => Promise<Response>): Promise<Response | null> {
  const res = await send(false)
  if (res.status !== 409) return res
  const body = await res
    .clone()
    .json()
    .catch(() => null)
  if (body?.code !== 'model_locked') return res
  return (await confirmTakeOver(body.model, body.holder)) ? send(true) : null
}

/** Move the model a blocked thread waits for back to it, after the same question. */
export async function takeBack(threadId: string): Promise<void> {
  const block = blockOf(threadId)
  if (!block || !(await confirmTakeOver(block.model, block.holder))) return
  const res = await apiFetch(`/api/threads/${encodeURIComponent(threadId)}/take-model`, { method: 'POST' })
  if (res.ok) setModelLocks((await res.json()).locks)
}

/** Keep `modelLocks` current. */
export function initModelLocks(ws: WsStore): () => void {
  const load = () =>
    void apiFetch('/api/model-locks')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.locks) setModelLocks(data.locks)
      })
      .catch(() => {
        /* the next change or reconnect brings them */
      })
  load()
  const offs = [ws.on('chat.model-locks', (msg: any) => setModelLocks(msg.locks ?? [])), ws.on('ws.reconnected', load)]
  return () => offs.forEach((off) => off())
}
