// The model servers in `localModels.servers`: their state, and start, stop and
// load. systemd and the unit files are the record of what runs; the registry is
// the record of the models. The only state held here is the operation in progress.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { LocalModelServer, LocalModelsConfig } from '@sovereign/config'
import type {
  LocalModelsState,
  ModelState,
  Operation,
  OperationPhase,
  ServerAction,
  ServerState
} from '@sovereign/core/local-models'
import { ggufInfo, kvCacheBytes, modelFileBytes } from './gguf.js'
import { processGttBytes, readMachineMemory, type MachineMemory } from './machine.js'
import { probeServer } from './probe.js'
import {
  addModel,
  expandHome,
  readRegistry,
  RegistryError,
  setActiveModel,
  unregisteredFiles,
  type NewModel,
  type Registry,
  type RegistryModel
} from './registry.js'
import { checkFit, type Fit, type Footprint } from './rules.js'
import { createSystemd, type Systemd, type UnitState } from './systemd.js'
import { execStartWords, flagValue, memoryDropIn, serverCommand, unitText } from './unit.js'

const DEFAULT_MEMORY_MAX = '32G'
/** Context assumed for a unit that does not set one. */
const UNKNOWN_CTX = 4096

export type { LocalModelsState, ModelState, Operation, OperationPhase, ServerAction, ServerState }

export class LocalModelError extends Error {
  readonly status: number
  readonly reasons: string[]
  readonly forceable: boolean

  constructor(message: string, status: number, reasons: string[] = [], forceable = false) {
    super(message)
    this.status = status
    this.reasons = reasons
    this.forceable = forceable
  }
}

export interface LocalModelsOptions {
  config: () => LocalModelsConfig
  systemd?: Systemd
  fetch?: typeof fetch
  machine?: () => MachineMemory
  processGtt?: (pid: number) => number
  /** Where user units live. */
  unitDir?: string
  emit?: (type: 'local-models.operation' | 'local-models.changed', payload: unknown) => void
  log?: (message: string) => void
  pollMs?: number
  progressMs?: number
}

const RUNNING = new Set(['active', 'activating', 'reloading'])

const readIfThere = (file: string): string | undefined => {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function putFile(file: string, content: string | undefined): void {
  if (content === undefined) return fs.rmSync(file, { force: true })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

/** What a unit file says it serves. */
interface Served {
  file?: string
  ctx: number
}

export function createLocalModels(options: LocalModelsOptions) {
  const systemd = options.systemd ?? createSystemd()
  const fetchImpl = options.fetch ?? fetch
  const machine = options.machine ?? (() => readMachineMemory())
  const processGtt = options.processGtt ?? ((pid: number) => processGttBytes(pid))
  const unitDir = options.unitDir ?? path.join(os.homedir(), '.config', 'systemd', 'user')
  const emit = options.emit ?? (() => {})
  const log = options.log ?? (() => {})
  const pollMs = options.pollMs ?? 1000
  const progressMs = options.progressMs ?? 3000

  let operation: Operation | undefined
  /** Taken before the first await of an operation, so two requests cannot both pass. */
  let locked = false
  let disposed = false
  let running: Promise<void> = Promise.resolve()

  const unitFile = (server: LocalModelServer) => path.join(unitDir, server.unit)
  const dropInFile = (server: LocalModelServer) => path.join(unitDir, `${server.unit}.d`, 'memory.conf')
  const registryFile = () => expandHome(options.config().registry)

  const registry = (): Registry => readRegistry(registryFile())

  const optionalRegistry = (): { registry?: Registry; error?: string } => {
    try {
      return { registry: registry() }
    } catch (err) {
      return { error: (err as Error).message }
    }
  }

  function served(server: LocalModelServer): Served {
    const words = execStartWords(readIfThere(unitFile(server)) ?? '')
    const file = flagValue(words, '--model', '-m')
    return { file, ctx: Number(flagValue(words, '--ctx-size', '-c')) || UNKNOWN_CTX }
  }

  function footprint(file: string, ctx: number): Footprint | undefined {
    try {
      return { fileBytes: modelFileBytes(file), kvBytes: kvCacheBytes(ggufInfo(file), ctx) }
    } catch {
      return undefined
    }
  }

  const keyOf = (reg: Registry | undefined, file: string | undefined): string | undefined =>
    reg && file
      ? Object.keys(reg.models).find((k) => path.resolve(reg.models_dir, reg.models[k]!.file) === path.resolve(file))
      : undefined

  function find(id: string): LocalModelServer {
    const server = options.config().servers.find((s) => s.id === id)
    if (!server) throw new LocalModelError('No such model server.', 404)
    return server
  }

  const showAll = async (): Promise<Array<{ server: LocalModelServer; unit?: UnitState }>> =>
    Promise.all(
      options.config().servers.map(async (server) => ({
        server,
        unit: await systemd.show(server.unit).catch(() => undefined)
      }))
    )

  /** The memory checks for putting `model` on `server`, given what every server runs now. */
  function fitOn(
    server: LocalModelServer,
    model: Footprint,
    units: Awaited<ReturnType<typeof showAll>>,
    memory: MachineMemory,
    freed: number
  ): Fit {
    const others = units
      .filter((u) => u.server.id !== server.id && u.unit && RUNNING.has(u.unit.active))
      .map((u) => {
        const file = served(u.server).file
        return { label: u.server.label, fileBytes: (file && footprint(file, 0)?.fileBytes) || 0 }
      })
    return checkFit({ model, machine: memory, freedBytes: freed, others, rules: options.config().rules })
  }

  const freedBy = (unit: UnitState | undefined): number => (unit && RUNNING.has(unit.active) ? processGtt(unit.pid) : 0)

  async function state(): Promise<LocalModelsState> {
    const { registry: reg, error } = optionalRegistry()
    const units = await showAll()
    const memory = machine()
    const freed = new Map(units.map((u) => [u.server.id, freedBy(u.unit)]))

    const servers = await Promise.all(
      units.map(async ({ server, unit }): Promise<ServerState> => {
        const active = !!unit && RUNNING.has(unit.active)
        // Only an active unit: anything else answering on the port is not this server.
        const probe = active ? await probeServer(server.port, fetchImpl) : { healthy: false }
        const now = served(server)
        const file = ('modelPath' in probe ? probe.modelPath : undefined) ?? now.file
        const modelKey = keyOf(reg, file)
        const size = !active && now.file ? footprint(now.file, now.ctx) : undefined
        return {
          id: server.id,
          label: server.label,
          port: server.port,
          unit: server.unit,
          protected: !!server.protected,
          installed: !!unit?.loaded,
          active,
          healthy: probe.healthy,
          busy: 'busy' in probe ? probe.busy : undefined,
          modelKey,
          model:
            (modelKey ? reg!.models[modelKey]!.label : undefined) ??
            ('modelName' in probe && probe.modelName ? path.basename(probe.modelName) : undefined) ??
            (file ? path.basename(file) : undefined),
          memoryBytes: unit?.memoryBytes ?? null,
          ...(size ? { startFit: fitOn(server, size, units, memory, 0) } : {})
        }
      })
    )

    const models = Object.entries(reg?.models ?? {}).map(([key, entry]): ModelState => {
      const file = path.resolve(reg!.models_dir, entry.file)
      const size = footprint(file, entry.ctx_default)
      const fit: Record<string, Fit> = {}
      if (size)
        for (const { server } of units)
          if (!server.protected) fit[server.id] = fitOn(server, size, units, memory, freed.get(server.id)!)
      return {
        key,
        label: entry.label,
        sizeBytes: size?.fileBytes ?? 0,
        ctx: entry.ctx_default,
        notes: entry.notes,
        missing: !size,
        fit
      }
    })

    return {
      servers,
      machine: memory,
      models,
      unregistered: reg ? unregisteredFiles(reg) : [],
      registryError: error,
      operation: operation && snapshot(operation)
    }
  }

  const finished = (op: Operation) => op.phase === 'done' || op.phase === 'failed'

  const snapshot = (op: Operation): Operation => ({
    ...op,
    elapsedSec: finished(op) ? op.elapsedSec : Math.round((Date.now() - Date.parse(op.startedAt)) / 1000)
  })

  function progress(op: Operation, phase: OperationPhase, error?: string): void {
    op.elapsedSec = Math.round((Date.now() - Date.parse(op.startedAt)) / 1000)
    op.phase = phase
    if (error) op.error = error
    emit('local-models.operation', { ...op })
  }

  /**
   * Take the lock, run the checks, then the work. `check` throwing releases the
   * lock and records nothing; the work's failure becomes the operation's.
   */
  async function operate(
    request: Pick<Operation, 'serverId' | 'action' | 'model'>,
    check: () => Promise<(op: Operation) => Promise<void>>
  ): Promise<{ operation: Operation; done: Promise<void> }> {
    if (locked) throw new LocalModelError('Another change is in progress. Wait for it to finish.', 409)
    locked = true
    let work: (op: Operation) => Promise<void>
    try {
      work = await check()
    } catch (err) {
      locked = false
      throw err
    }
    const op: Operation = {
      ...request,
      id: `${request.action}-${Date.now().toString(36)}`,
      phase: 'working',
      startedAt: new Date().toISOString(),
      elapsedSec: 0
    }
    operation = op
    emit('local-models.operation', { ...op })
    const ticker = setInterval(() => emit('local-models.operation', snapshot(op)), progressMs)
    running = (async () => {
      try {
        await work(op)
        progress(op, 'done')
      } catch (err) {
        log(`${op.action} on ${op.serverId} failed: ${(err as Error).message}`)
        progress(op, 'failed', (err as Error).message)
      } finally {
        clearInterval(ticker)
        locked = false
        emit('local-models.changed', { serverId: op.serverId, action: op.action, ok: op.phase === 'done' })
      }
    })()
    return { operation: { ...op }, done: running }
  }

  /** Until the unit serves `file` and answers; throws when it dies or takes too long. */
  async function waitHealthy(server: LocalModelServer, file: string | undefined): Promise<void> {
    const { loadTimeoutSec } = options.config()
    const deadline = Date.now() + loadTimeoutSec * 1000
    const before = (await systemd.show(server.unit)).restarts
    while (!disposed) {
      const unit = await systemd.show(server.unit)
      if (
        unit.active === 'failed' ||
        unit.active === 'inactive' ||
        unit.sub === 'auto-restart' ||
        unit.restarts > before
      )
        throw new Error('The model server stopped while loading. Check its logs.')
      const probe = await probeServer(server.port, fetchImpl)
      if (probe.healthy && (!file || !probe.modelPath || path.resolve(probe.modelPath) === path.resolve(file))) return
      if (Date.now() >= deadline) throw new Error(`The model did not load within ${loadTimeoutSec} seconds.`)
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
    throw new Error('Sovereign shut down while the model was loading.')
  }

  const refuse = (fit: Fit, force: boolean): void => {
    if (fit.reasons.length && !(force && fit.forceable))
      throw new LocalModelError(fit.reasons.join(' '), 409, fit.reasons, fit.forceable)
  }

  /** Protected servers take no stop and no load, forced or not: unprotect them in the config. */
  const guard = (server: LocalModelServer): void => {
    if (server.protected) throw new LocalModelError(`${server.label} is locked. Change it in the settings file.`, 403)
  }

  async function start(id: string, { force = false }: { force?: boolean } = {}) {
    const server = find(id)
    return operate({ serverId: id, action: 'start' }, async () => {
      const units = await showAll()
      const unit = units.find((u) => u.server.id === id)!.unit
      if (!unit?.loaded) throw new LocalModelError(`${server.label} has no service yet. Load a model onto it.`, 409)
      if (RUNNING.has(unit.active)) throw new LocalModelError(`${server.label} is already running.`, 409)
      const now = served(server)
      const size = now.file ? footprint(now.file, now.ctx) : undefined
      if (now.file && !size) throw new LocalModelError('The model file is missing. Load another model.', 409)
      // `force` never applies to a protected server.
      if (size) refuse(fitOn(server, size, units, machine(), 0), force && !server.protected)
      return async (op) => {
        // A protected unit is never written to.
        if (!server.protected && unit.memoryMaxBytes === null) {
          putFile(dropInFile(server), memoryDropIn(server.memoryMax ?? DEFAULT_MEMORY_MAX))
          await systemd.daemonReload()
        }
        await systemd.resetFailed(server.unit)
        await systemd.start(server.unit)
        progress(op, 'loading')
        try {
          await waitHealthy(server, now.file)
        } catch (err) {
          if (!disposed) await systemd.stop(server.unit).catch((e) => log(`stop failed: ${(e as Error).message}`))
          throw err
        }
      }
    })
  }

  async function stop(id: string) {
    const server = find(id)
    guard(server)
    return operate({ serverId: id, action: 'stop' }, async () => () => systemd.stop(server.unit))
  }

  async function load(id: string, { model: key, force = false }: { model: string; force?: boolean }) {
    const server = find(id)
    guard(server)
    return operate({ serverId: id, action: 'load', model: key }, async () => {
      const reg = registry()
      const entry: RegistryModel | undefined = Object.prototype.hasOwnProperty.call(reg.models, key)
        ? reg.models[key]
        : undefined
      if (!entry) throw new LocalModelError('That model is not in the list.', 404)
      const command = serverCommand(reg, key, entry, server.port)
      const file = path.resolve(reg.models_dir, entry.file)
      const size = footprint(file, entry.ctx_default)
      if (!size) throw new LocalModelError('The model file is missing.', 409)
      try {
        fs.accessSync(command.bin, fs.constants.X_OK)
      } catch {
        throw new LocalModelError('The server program for this model is missing.', 409)
      }
      const units = await showAll()
      const unit = units.find((u) => u.server.id === id)!.unit
      if (!unit) throw new LocalModelError('The service manager does not answer.', 503)
      refuse(fitOn(server, size, units, machine(), freedBy(unit)), force)
      const text = unitText({
        description: `llama.cpp inference server (${entry.label})`,
        command,
        conflicts: server.conflicts
      })
      const dropIn = memoryDropIn(server.memoryMax ?? DEFAULT_MEMORY_MAX)
      const wasRunning = RUNNING.has(unit.active)

      return async (op) => {
        const previous = { unit: readIfThere(unitFile(server)), dropIn: readIfThere(dropInFile(server)) }
        try {
          putFile(unitFile(server), text)
          putFile(dropInFile(server), dropIn)
          await systemd.daemonReload()
          await systemd.resetFailed(server.unit)
          await systemd.restart(server.unit)
          progress(op, 'loading')
          await waitHealthy(server, file)
        } catch (err) {
          // On shutdown the unit goes on loading by itself; leave it.
          if (disposed) throw err
          progress(op, 'restoring')
          try {
            if (previous.unit === undefined) await systemd.stop(server.unit)
            putFile(unitFile(server), previous.unit)
            putFile(dropInFile(server), previous.dropIn)
            await systemd.daemonReload()
            await systemd.resetFailed(server.unit)
            if (previous.unit !== undefined) {
              if (wasRunning) await systemd.restart(server.unit)
              else await systemd.stop(server.unit)
            }
          } catch (restoreErr) {
            throw new Error(
              `${(err as Error).message} The old model could not be restored: ${(restoreErr as Error).message}`
            )
          }
          throw err
        }
        // `llama-swap` reads `active` for the main server: the first unlocked one.
        if (options.config().servers.find((s) => !s.protected)?.id === server.id) {
          try {
            setActiveModel(registryFile(), key)
          } catch (err) {
            log(`could not record the active model: ${(err as Error).message}`)
          }
        }
      }
    })
  }

  function register(input: NewModel): RegistryModel {
    try {
      const added = addModel(registryFile(), input)
      emit('local-models.changed', { action: 'add', model: input.key, ok: true })
      return added
    } catch (err) {
      if (err instanceof RegistryError) throw new LocalModelError(err.message, 400)
      throw err
    }
  }

  return {
    state,
    start,
    stop,
    load,
    register,
    operation: () => operation && snapshot(operation),
    /** Stop watching a load; the unit carries on. */
    async dispose(): Promise<void> {
      disposed = true
      await running
    }
  }
}

export type LocalModels = ReturnType<typeof createLocalModels>
