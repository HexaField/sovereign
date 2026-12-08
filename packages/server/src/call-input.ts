import {
  formatCallLine,
  gateLine,
  type CallGateState,
  type CallHandlers,
  type CallLine,
  type CallSpec
} from '@sovereign/ad4m'
import type { CallListen, ThreadInfo } from '@sovereign/core'

// The waker input of a call thread: WE already transcribes each person's speech and writes the
// lines into the call record in the AD4M space. Sovereign listens to that record through its
// AD4M waker and feeds each new line into the call thread: a line that addresses the agent
// starts a turn, any other line is context only (`calls.followUpMs` widens that).

/** The `calls.*` config, read at every use so a change needs no restart. */
export interface CallsConfig {
  defaultInput: 'stt' | 'waker'
  addressNames: string[]
  followUpMs: number
}

export interface CallInputDeps {
  /** The AD4M service, or undefined when `ad4m.host` is unset. */
  ad4m?: {
    isConnected(): boolean
    watchCall(spec: CallSpec, handlers: CallHandlers): void
    unwatchCall(id: string): void
  }
  calls: () => CallsConfig
  /** Put one transcript line into the thread: a turn, or `contextOnly`. */
  send(threadId: string, text: string, contextOnly: boolean): Promise<void>
  /** Show a failure on the thread. */
  report(threadId: string, message: string): void
}

export type ListenCheck = { ok: true; listen: CallListen } | { ok: false; status: 400 | 409; error: string }

export interface CallInput {
  /** Validate the `listen` of a thread-create body; fills the mode from `calls.defaultInput`. */
  check(toolProfile: unknown, listen: unknown): ListenCheck | { ok: true; listen: undefined }
  /** Start the waker input of a created thread. A no-op for any other thread. */
  start(thread: ThreadInfo): void
  /** Stop a thread's waker input and drop its seen set. */
  stop(threadId: string): void
  stopAll(): void
}

const RECORD = /^ad4m:\/\/obj\/[a-z]{24}$/

export function createCallInput(deps: CallInputDeps): CallInput {
  const active = new Map<string, { id: string; gate: CallGateState; chain: Promise<void> }>()

  function check(toolProfile: unknown, listen: unknown): ListenCheck | { ok: true; listen: undefined } {
    if (listen === undefined || listen === null) {
      // A call thread with no `listen` takes the default input; any other thread has none.
      if (toolProfile !== 'call') return { ok: true, listen: undefined }
      return deps.calls().defaultInput === 'waker'
        ? { ok: false, status: 400, error: 'listen.perspective and listen.record are required for waker input' }
        : { ok: true, listen: { mode: 'stt' } }
    }
    if (toolProfile !== 'call') {
      return { ok: false, status: 400, error: 'listen is only for a thread with toolProfile "call"' }
    }
    if (typeof listen !== 'object' || Array.isArray(listen)) {
      return { ok: false, status: 400, error: 'listen must be an object' }
    }
    const { mode: rawMode, perspective, record } = listen as Record<string, unknown>
    const mode = rawMode ?? deps.calls().defaultInput
    if (mode !== 'stt' && mode !== 'waker') {
      return { ok: false, status: 400, error: 'listen.mode must be "stt" or "waker"' }
    }
    if (mode === 'stt') return { ok: true, listen: { mode: 'stt' } }
    if (typeof perspective !== 'string' || !perspective.trim() || typeof record !== 'string' || !record.trim()) {
      return { ok: false, status: 400, error: 'listen.perspective and listen.record are required for waker input' }
    }
    if (!RECORD.test(record)) {
      return {
        ok: false,
        status: 400,
        error: 'listen.record must be a call record IRI (ad4m://obj/<24 lowercase letters>)'
      }
    }
    if (!deps.ad4m?.isConnected()) {
      return { ok: false, status: 409, error: "AD4M is not connected: waker input needs the agent's executor" }
    }
    return { ok: true, listen: { mode: 'waker', perspective: perspective.trim(), record: record.trim() } }
  }

  function start(thread: ThreadInfo): void {
    const listen = thread.listen
    if (listen?.mode !== 'waker' || !listen.perspective || !listen.record || !deps.ad4m) return
    const entry = { id: `call-${thread.id}`, gate: {} as CallGateState, chain: Promise.resolve() }
    active.set(thread.id, entry)
    const handlers: CallHandlers = {
      onLines: (lines) => {
        entry.chain = entry.chain.then(() => deliver(thread.id, entry, lines))
      },
      onError: (message) => {
        if (active.get(thread.id) === entry) deps.report(thread.id, `call record subscription failed: ${message}`)
      }
    }
    deps.ad4m.watchCall({ id: entry.id, perspective: listen.perspective, record: listen.record }, handlers)
  }

  async function deliver(threadId: string, entry: { gate: CallGateState }, lines: CallLine[]): Promise<void> {
    for (const line of lines) {
      if (active.get(threadId) !== entry) return
      const { addressNames, followUpMs } = deps.calls()
      const verdict = gateLine(line.text, line.at, entry.gate, { names: addressNames, followUpMs })
      entry.gate = verdict.state
      try {
        await deps.send(threadId, formatCallLine(line.name, line.text), !verdict.startTurn)
      } catch (e) {
        deps.report(threadId, `call line not delivered: ${(e as Error)?.message ?? e}`)
      }
    }
  }

  function stop(threadId: string): void {
    const entry = active.get(threadId)
    if (!entry) return
    active.delete(threadId)
    deps.ad4m?.unwatchCall(entry.id)
  }

  return {
    check,
    start,
    stop,
    stopAll() {
      for (const id of [...active.keys()]) stop(id)
    }
  }
}
