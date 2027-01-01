// The model lock store (contract: `ModelLock` in @sovereign/core). It keeps who
// holds each local model in `<dataDir>/model-locks.json`, follows thread route
// changes and deletes on the bus, and reports on it:
// `model-lock.changed` (holders or waiting threads changed) and
// `model-lock.refused` ({ threadId, error }).

import fs from 'node:fs'
import path from 'node:path'
import {
  ModelLockedError,
  type AgentRoute,
  type EventBus,
  type LocalModelRef,
  type ModelBlock,
  type ModelLock,
  type ModelLockThread,
  type ModelRun,
  type RouteCatalogue
} from '@sovereign/core'
import type { ModelEndpoint } from '@sovereign/config'
import type { LocalLlmConfig } from './local-llm/config.js'
import { resolveEndpoint } from './local-llm/endpoint-resolver.js'

export interface LocalModelConfig {
  localLlm: LocalLlmConfig
  endpoints: Record<string, ModelEndpoint>
}

/** One server however it is written: case, a trailing slash, `/v1` and `localhost` do not matter. */
function serverUrl(baseUrl: string): string {
  return baseUrl.trim().toLowerCase().replace(/\/+$/, '').replace(/\/v1$/, '').replace('//localhost', '//127.0.0.1')
}

function ref(baseUrl: string, model: string): LocalModelRef {
  const url = serverUrl(baseUrl)
  return { key: `${url} ${model}`, baseUrl: url, model }
}

/** The local model a run uses, undefined for a cloud one. `local` overrides the endpoint's own flag. */
export function localModelRef(
  run: ModelRun & { local?: boolean; localLlmEndpoint?: string },
  cfg: LocalModelConfig
): LocalModelRef | undefined {
  if (run.adapter === 'local-llm') {
    // The local backend picks the server (the route's, else by model) and may send another id (resolveEndpoint).
    // A session with no model of its own takes the configured one (local-llm.ts ensureSession).
    const sent = resolveEndpoint(run.model || cfg.localLlm.model, cfg.localLlm, run.localLlmEndpoint)
    return ref(sent.baseUrl, sent.model)
  }
  const endpoint = run.endpoint ? cfg.endpoints[run.endpoint] : undefined
  return endpoint && (run.local ?? endpoint.local) && run.model ? ref(endpoint.baseUrl, run.model) : undefined
}

/** The local model a thread route uses: the provider says whether it is local. */
export function routeModelRef(
  route: AgentRoute,
  catalogue: RouteCatalogue,
  cfg: LocalModelConfig
): LocalModelRef | undefined {
  const provider = catalogue[route.provider]
  return localModelRef(
    {
      adapter: route.harness,
      model: route.version,
      endpoint: provider?.endpoint,
      local: !!provider?.local,
      localLlmEndpoint: provider?.localLlmEndpoint
    },
    cfg
  )
}

interface Holding {
  threadId: string
  model: string
  baseUrl: string
  since: number
}

export interface ModelLockDeps {
  dataDir: string
  bus: EventBus
  threads: {
    get(id: string): ModelLockThread | undefined
    list(): ModelLockThread[]
  }
  /** The local model a thread's route uses. */
  refOf(thread: ModelLockThread): LocalModelRef | undefined
  refOfRun(run: ModelRun): LocalModelRef | undefined
}

export function createModelLock(deps: ModelLockDeps): ModelLock {
  const file = path.join(deps.dataDir, 'model-locks.json')
  const holdings = new Map<string, Holding>(load())
  let stop: (previousThreadId: string) => Promise<void> = async () => {}

  function load(): [string, Holding][] {
    try {
      return Object.entries(JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, Holding>)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[model-lock] cannot read ${file}:`, err)
      return []
    }
  }

  function persist(): void {
    fs.mkdirSync(deps.dataDir, { recursive: true })
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(holdings), null, 2))
    fs.renameSync(`${file}.tmp`, file)
  }

  function emit(type: string, payload: Record<string, unknown>): void {
    deps.bus.emit({ type, timestamp: new Date().toISOString(), source: 'model-lock', payload })
  }
  const changed = () => emit('model-lock.changed', {})

  const live = (id: string): ModelLockThread | undefined => {
    const t = deps.threads.get(id)
    return t && !t.archived ? t : undefined
  }

  /** The thread that holds `key`. A holding whose thread is gone or moved off is dropped here. */
  function holderOf(key: string): ModelLockThread | undefined {
    const held = holdings.get(key)
    if (!held) return undefined
    const t = live(held.threadId)
    if (t && deps.refOf(t)?.key === key) return t
    holdings.delete(key)
    persist()
    return undefined
  }

  function give(model: LocalModelRef, threadId: string): void {
    holdings.set(model.key, { threadId, model: model.model, baseUrl: model.baseUrl, since: Date.now() })
    persist()
  }

  function blockOn(model: LocalModelRef | undefined, threadId: string): ModelBlock | undefined {
    const holder = model && holderOf(model.key)
    return holder && holder.id !== threadId
      ? { model: model.model, holder: { id: holder.id, label: holder.label } }
      : undefined
  }

  function blocked(threadId: string): ModelBlock | undefined {
    const t = live(threadId)
    return t && blockOn(deps.refOf(t), threadId)
  }

  function check(threadId: string): void {
    const block = blocked(threadId)
    if (!block) return
    const error = new ModelLockedError(block)
    emit('model-lock.refused', { threadId, error: error.message })
    throw error
  }

  /** The thread holds its route's model when no other thread does. True when that is new. */
  function hold(threadId: string): boolean {
    const t = live(threadId)
    const model = t && deps.refOf(t)
    if (!model || holderOf(model.key)) return false
    give(model, threadId)
    return true
  }

  /**
   * After a thread appeared, its route changed or it went away. It takes a free
   * model here only when it names one; a thread on the default takes it at its first turn.
   */
  function follow(threadId: string): void {
    for (const [key, held] of holdings) if (held.threadId === threadId) holderOf(key)
    const t = live(threadId)
    if (t?.route || t?.model) hold(threadId)
    changed()
  }

  deps.bus.on('thread.created', (e) => follow((e.payload as { thread: { id: string } }).thread.id))
  deps.bus.on('thread.updated', (e) => {
    const { threadId, patch } = e.payload as { threadId: string; patch: Record<string, unknown> }
    if (['route', 'harness', 'model', 'archived'].some((field) => field in patch)) follow(threadId)
    // The list carries thread names.
    else if ('label' in patch) changed()
  })
  deps.bus.on('thread.deleted', (e) => follow((e.payload as { threadId: string }).threadId))

  return {
    blocked,
    blockedChange(threadId, next) {
      const t = live(threadId)
      if (!t) return undefined
      const model = deps.refOf({ ...t, ...next })
      return model?.key === deps.refOf(t)?.key ? undefined : blockOn(model, threadId)
    },
    check,
    claim(threadId) {
      check(threadId)
      if (hold(threadId)) changed()
    },
    async takeOver(threadId) {
      const t = live(threadId)
      const model = t && deps.refOf(t)
      if (!model) return
      const previous = holderOf(model.key)
      if (previous?.id === threadId) return
      // Held first, so nothing the stop sets off can start the previous holder again.
      give(model, threadId)
      try {
        if (previous) await stop(previous.id)
      } finally {
        // The lock has moved even when the stop failed.
        changed()
      }
    },
    checkRun(threadId, run) {
      const block = blockOn(deps.refOfRun(run), threadId ?? '')
      if (block) throw new ModelLockedError(block)
    },
    list() {
      return [...holdings].flatMap(([key, held]) => {
        const holder = holderOf(key)
        if (!holder) return []
        const waiting = deps.threads
          .list()
          .filter((t) => !t.archived && t.id !== holder.id && deps.refOf(t)?.key === key)
        return [
          {
            model: held.model,
            baseUrl: held.baseUrl,
            holder: { id: holder.id, label: holder.label },
            blocked: waiting.map((t) => ({ id: t.id, label: t.label }))
          }
        ]
      })
    },
    onTakeOver(fn) {
      stop = fn
    }
  }
}
