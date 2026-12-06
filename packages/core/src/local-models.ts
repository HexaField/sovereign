// What `/api/local-models` and the `local-models` WS channel send. Shared by
// @sovereign/local-models and the client.

export interface MachineMemory {
  ramTotal: number
  ramAvailable: number
  /** Undefined on a machine whose GPU driver does not report GTT. */
  gttTotal?: number
  gttFree?: number
}

export interface Fit {
  /** Why the model cannot run now; empty when it can. */
  reasons: string[]
  /** Only memory checks failed, which `force` may override. */
  forceable: boolean
}

export type ServerAction = 'start' | 'stop' | 'load'
export type OperationPhase = 'working' | 'loading' | 'restoring' | 'done' | 'failed'

export interface Operation {
  id: string
  serverId: string
  action: ServerAction
  /** The registry key a load puts on the server. */
  model?: string
  phase: OperationPhase
  startedAt: string
  elapsedSec: number
  error?: string
}

export interface ServerState {
  id: string
  label: string
  port: number
  unit: string
  protected: boolean
  /** The unit file exists. */
  installed: boolean
  active: boolean
  healthy: boolean
  busy?: boolean
  /** The registry key of the model the unit serves. */
  modelKey?: string
  /** The registry label, else the name the server reports, else the file name. */
  model?: string
  memoryBytes: number | null
  /** Why a stopped server cannot start now. */
  startFit?: Fit
}

export interface ModelState {
  key: string
  label: string
  sizeBytes: number
  ctx: number
  notes?: string
  /** The file is not on disk. */
  missing: boolean
  /** By server id: can this model be loaded there now. Protected servers have no entry. */
  fit: Record<string, Fit>
}

export interface LocalModelsState {
  servers: ServerState[]
  machine: MachineMemory
  models: ModelState[]
  unregistered: Array<{ file: string; sizeBytes: number }>
  /** Why the model list is empty. */
  registryError?: string
  /** The operation in progress, else the last one. */
  operation?: Operation
}
