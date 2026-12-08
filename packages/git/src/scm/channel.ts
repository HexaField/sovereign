// The `scm` WebSocket channel: a client subscribes per scope, the server
// watches only the checkouts of subscribed scopes and pushes
// `{ type: 'scm.changed', scope, checkouts }` once per burst of changes.
//
// The hub's subscribe message is `{ type: 'subscribe', channels: ['scm'], scope: { scope: 'thread:<id>' } }`
// (the hub scopes subscriptions by a string record); `unsubscribe` takes no scope there, so it drops
// every scm scope of that connection.
//
// A checkout is watched through:
//  - its git dir (HEAD, index, MERGE_HEAD, …) and the common dir (packed-refs) for a worktree,
//  - its refs directory, recursively (commits, branch moves, fetches),
//  - its work tree: the server's shared file watcher (bus `file.changed` / `file.deleted`) when the
//    checkout sits under a root it covers, else a watcher of its own.

import fs from 'node:fs'
import path from 'node:path'
import type { BusEvent, BusHandler, EventBus, Unsubscribe, WsChannelOptions, WsMessage } from '@sovereign/core'
import { createMultiRootFileWatcher, isWithin } from '@sovereign/files'
import type { ScmService, ScmWatchTarget } from './service.js'
import { isScmScope, type ScmScope } from './types.js'

export const SCM_CHANNEL = 'scm'

export interface ScmChannelHub {
  registerChannel(name: string, options: WsChannelOptions): void
  broadcastToChannel(channel: string, msg: WsMessage, scope?: Record<string, string>): void
}

export interface ScmChannelDeps {
  ws: ScmChannelHub
  scm: Pick<ScmService, 'watchTargets' | 'invalidate'>
  /** The server bus the shared file watcher emits on. */
  bus?: Pick<EventBus, 'on'>
  /** Roots the shared file watcher covers; a checkout under one is not watched twice. */
  coveredRoots?: string[]
  /** Quiet period that ends a burst. Default 100 ms. */
  debounceMs?: number
  /** A burst that never goes quiet still pushes this long after its first change. Default 400 ms. */
  maxWaitMs?: number
  /** How often subscribed scopes are re-listed (a thread touched a new repo, a worktree was added). Default 30 s. */
  rescanMs?: number
  /** Watch a work tree outside the covered roots; default: a file watcher of its own. */
  watchWorkTree?: (dir: string, onChange: (fullPath: string) => void) => { stop(): void }
}

export interface ScmChannel {
  /** Checkouts under watch */
  watchedCount(): number
  /** Scopes with at least one subscriber */
  scopes(): ScmScope[]
  /** Resolves once every pending scope listing has settled (tests). */
  idle(): Promise<void>
  stop(): void
}

interface Watch {
  target: ScmWatchTarget
  scopes: Set<ScmScope>
  /** The work tree comes through the shared watcher's bus events. */
  viaBus: boolean
  close: () => void
}

interface ScopeState {
  devices: Set<string>
  targets: Map<string, ScmWatchTarget>
  loaded: boolean
}

/** A bus that only fans events out, for a checkout's own work-tree watcher. */
function createLocalBus(): EventBus {
  const handlers = new Set<BusHandler>()
  return {
    emit(event: BusEvent) {
      for (const h of handlers) void h(event)
    },
    on(_pattern: string, handler: BusHandler): Unsubscribe {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    once(_pattern: string, handler: BusHandler): Unsubscribe {
      const off = this.on('*', (e) => {
        off()
        return handler(e)
      })
      return off
    },
    async *replay() {},
    history: () => []
  }
}

function defaultWatchWorkTree(dir: string, onChange: (fullPath: string) => void): { stop(): void } {
  const bus = createLocalBus()
  bus.on('*', (e) => {
    const p = (e.payload as { fullPath?: string } | undefined)?.fullPath
    if (p) onChange(p)
  })
  const w = createMultiRootFileWatcher(bus, [dir])
  w.start()
  return { stop: () => w.stop() }
}

function watchDir(dir: string, recursive: boolean, onChange: (name: string) => void): fs.FSWatcher | null {
  try {
    const w = fs.watch(dir, { recursive, persistent: false }, (_ev, name) => onChange(name ? String(name) : ''))
    w.on('error', () => {}) // the directory went away; a rescan drops the checkout
    return w
  } catch {
    return null
  }
}

export function registerScmChannel(deps: ScmChannelDeps): ScmChannel {
  const debounceMs = deps.debounceMs ?? 100
  const maxWaitMs = deps.maxWaitMs ?? 400
  const watchWorkTree = deps.watchWorkTree ?? defaultWatchWorkTree
  const covered = (deps.coveredRoots ?? []).map((r) => path.resolve(r))

  const deviceScopes = new Map<string, Set<ScmScope>>()
  const scopeStates = new Map<ScmScope, ScopeState>()
  const watches = new Map<string, Watch>() // by checkout path
  const pending = new Map<ScmScope, Set<string>>()
  const inflight = new Set<Promise<void>>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let burstStart = 0
  let stopped = false

  function flush() {
    timer = null
    const batch = [...pending]
    pending.clear()
    for (const [scope, ids] of batch) {
      if (!scopeStates.has(scope) || !ids.size) continue
      deps.ws.broadcastToChannel(SCM_CHANNEL, { type: 'scm.changed', scope, checkouts: [...ids] }, { scope })
    }
  }

  function schedule() {
    if (stopped) return
    const now = Date.now()
    if (!timer) burstStart = now
    else clearTimeout(timer)
    const delay = Math.max(0, Math.min(debounceMs, burstStart + maxWaitMs - now))
    timer = setTimeout(flush, delay)
  }

  function queue(scope: ScmScope, ids: Iterable<string>) {
    let set = pending.get(scope)
    if (!set) pending.set(scope, (set = new Set()))
    for (const id of ids) set.add(id)
    schedule()
  }

  function changed(w: Watch) {
    deps.scm.invalidate(w.target.path)
    for (const scope of w.scopes) queue(scope, [w.target.id])
  }

  function acquire(target: ScmWatchTarget, scope: ScmScope) {
    const existing = watches.get(target.path)
    if (existing) {
      existing.scopes.add(scope)
      return
    }
    const closers: Array<() => void> = []
    const w: Watch = { target, scopes: new Set([scope]), viaBus: false, close: () => closers.forEach((c) => c()) }
    const onGit = (name: string) => {
      if (name.endsWith('.lock')) return // the rename that follows reports the real file
      changed(w)
    }
    const gitDirW = watchDir(target.gitDir, false, onGit)
    if (gitDirW) closers.push(() => gitDirW.close())
    if (target.commonDir !== target.gitDir) {
      const common = watchDir(target.commonDir, false, onGit)
      if (common) closers.push(() => common.close())
    }
    const refs = watchDir(path.join(target.commonDir, 'refs'), true, onGit)
    if (refs) closers.push(() => refs.close())
    w.viaBus = !!deps.bus && covered.some((r) => isWithin(r, target.path))
    if (!w.viaBus) {
      const tree = watchWorkTree(target.path, () => changed(w))
      closers.push(() => tree.stop())
    }
    watches.set(target.path, w)
  }

  function release(target: ScmWatchTarget, scope: ScmScope) {
    const w = watches.get(target.path)
    if (!w) return
    w.scopes.delete(scope)
    if (w.scopes.size) return
    w.close()
    watches.delete(target.path)
  }

  function refresh(scope: ScmScope) {
    const p = (async () => {
      const state = scopeStates.get(scope)
      if (!state) return
      let targets: ScmWatchTarget[]
      try {
        targets = (await deps.scm.watchTargets(scope)) ?? []
      } catch (err) {
        console.warn(`[scm] listing ${scope} failed: ${(err as Error).message}`)
        return
      }
      if (stopped || scopeStates.get(scope) !== state) return // unsubscribed meanwhile
      const next = new Map(targets.map((t) => [t.path, t]))
      const moved: string[] = []
      for (const [p, t] of state.targets) {
        if (!next.has(p)) {
          release(t, scope)
          moved.push(t.id)
        }
      }
      for (const [p, t] of next) {
        if (!state.targets.has(p)) {
          acquire(t, scope)
          moved.push(t.id)
        }
      }
      state.targets = next
      // A checkout that joined or left the scope changes the status list.
      if (state.loaded && moved.length) queue(scope, moved)
      state.loaded = true
    })()
    inflight.add(p)
    void p.finally(() => inflight.delete(p))
  }

  function dropScope(scope: ScmScope) {
    const state = scopeStates.get(scope)
    if (!state) return
    for (const t of state.targets.values()) release(t, scope)
    scopeStates.delete(scope)
    pending.delete(scope)
  }

  function leave(deviceId: string) {
    const scopes = deviceScopes.get(deviceId)
    if (!scopes) return
    deviceScopes.delete(deviceId)
    for (const scope of scopes) {
      const state = scopeStates.get(scope)
      if (!state) continue
      state.devices.delete(deviceId)
      if (!state.devices.size) dropScope(scope)
    }
  }

  deps.ws.registerChannel(SCM_CHANNEL, {
    serverMessages: ['scm.changed'],
    clientMessages: [],
    onSubscribe(deviceId, scopeRec) {
      const scope = scopeRec?.scope
      if (stopped || !isScmScope(scope)) return
      let mine = deviceScopes.get(deviceId)
      if (!mine) deviceScopes.set(deviceId, (mine = new Set()))
      mine.add(scope)
      let state = scopeStates.get(scope)
      if (!state) {
        state = { devices: new Set(), targets: new Map(), loaded: false }
        scopeStates.set(scope, state)
        state.devices.add(deviceId)
        refresh(scope)
      } else state.devices.add(deviceId)
    },
    onUnsubscribe: (deviceId) => leave(deviceId),
    onDisconnect: (deviceId) => leave(deviceId)
  })

  const offBus: Unsubscribe[] = []
  if (deps.bus) {
    const onFile: BusHandler = (e) => {
      const full = (e.payload as { fullPath?: string } | undefined)?.fullPath
      if (!full) return
      for (const w of watches.values()) if (w.viaBus && isWithin(w.target.path, full)) changed(w)
    }
    offBus.push(deps.bus.on('file.changed', onFile), deps.bus.on('file.deleted', onFile))
  }

  const rescan = setInterval(() => {
    for (const scope of scopeStates.keys()) refresh(scope)
  }, deps.rescanMs ?? 30_000)
  rescan.unref?.()

  return {
    watchedCount: () => watches.size,
    scopes: () => [...scopeStates.keys()],
    async idle() {
      while (inflight.size) await Promise.allSettled(inflight)
    },
    stop() {
      stopped = true
      clearInterval(rescan)
      if (timer) clearTimeout(timer)
      timer = null
      for (const off of offBus) off()
      for (const w of watches.values()) w.close()
      watches.clear()
      scopeStates.clear()
      deviceScopes.clear()
      pending.clear()
    }
  }
}
