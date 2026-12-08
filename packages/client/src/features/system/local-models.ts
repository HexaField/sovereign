// What the Local models tab shows, and its calls to /api/local-models.
// Pure apart from the fetches, so the tests cover the screen's decisions.

import type { LocalModelsState, ModelState, Operation, ServerState } from '@sovereign/core/local-models'
import { apiFetch } from '../../lib/api.js'

export type { LocalModelsState, ModelState, Operation, ServerState }

const GIB = 1024 ** 3

export function gb(bytes: number): string {
  const value = Math.max(0, bytes) / GIB
  return `${value.toFixed(value < 10 ? 1 : 0)} GB`
}

/** The share of `total` in use, 0 to 100. */
export const usedPercent = (free: number, total: number): number =>
  total > 0 ? Math.round(Math.min(1, Math.max(0, 1 - free / total)) * 100) : 0

export const inProgress = (op: Operation | undefined): op is Operation =>
  !!op && op.phase !== 'done' && op.phase !== 'failed'

export type Tone = 'ok' | 'busy' | 'off'

export function serverStatus(server: ServerState, op?: Operation): { text: string; tone: Tone } {
  if (inProgress(op) && op.serverId === server.id) {
    if (op.action === 'stop') return { text: 'Stopping', tone: 'busy' }
    if (op.action === 'start') return { text: 'Starting', tone: 'busy' }
    return { text: op.phase === 'restoring' ? 'Restoring' : 'Loading', tone: 'busy' }
  }
  if (!server.installed) return { text: 'Not set up', tone: 'off' }
  if (!server.active) return { text: 'Stopped', tone: 'off' }
  if (!server.healthy) return { text: 'Starting', tone: 'busy' }
  return { text: server.busy ? 'Busy' : 'Running', tone: 'ok' }
}

/** One line about the current or last change; undefined when there is nothing to say. */
export function operationNotice(
  op: Operation | undefined,
  state: LocalModelsState
): { text: string; failed: boolean } | undefined {
  if (!op || op.phase === 'done') return undefined
  const server = state.servers.find((s) => s.id === op.serverId)?.label ?? op.serverId
  const model = state.models.find((m) => m.key === op.model)?.label ?? op.model
  if (op.phase === 'failed') {
    const what =
      op.action === 'load' ? `load ${model} on ${server}` : `${op.action === 'stop' ? 'stop' : 'start'} ${server}`
    return { text: `Couldn't ${what}. ${op.error ?? ''}`.trim(), failed: true }
  }
  if (op.phase === 'restoring')
    return { text: `${model} didn't load. Restoring the old model on ${server}.`, failed: false }
  const verb = op.action === 'load' ? `Loading ${model} on` : op.action === 'stop' ? 'Stopping' : 'Starting'
  return { text: `${verb} ${server} · ${op.elapsedSec}s`, failed: false }
}

export interface Choice {
  /** The server serves this model now. */
  loaded: boolean
  disabled: boolean
  /** It does not fit by the memory checks, and the user may load it anyway. */
  forced: boolean
  reasons: string[]
}

/** How the picker for `server` offers `model`. */
export function modelChoice(model: ModelState, server: ServerState): Choice {
  const loaded = server.active && server.modelKey === model.key
  if (model.missing) return { loaded, disabled: true, forced: false, reasons: ['The file is missing.'] }
  const fit = model.fit[server.id] ?? { reasons: [], forceable: false }
  const blocked = fit.reasons.length > 0 && !fit.forceable
  return { loaded, disabled: loaded || blocked, forced: !loaded && fit.forceable, reasons: loaded ? [] : fit.reasons }
}

/** Whether Start is offered, and whether it needs the user's word first. */
export function startChoice(server: ServerState): { disabled: boolean; forced: boolean; reasons: string[] } {
  const reasons = server.startFit?.reasons ?? []
  // A locked server takes no override.
  const forced = reasons.length > 0 && !!server.startFit?.forceable && !server.protected
  return { disabled: reasons.length > 0 && !forced, forced, reasons }
}

export interface Confirm {
  title: string
  body: string
  button: string
}

/** What to ask before an action; undefined when it can go ahead. */
export function confirmFor(
  server: ServerState,
  action: 'start' | 'stop' | 'load',
  forcedReasons: string[] = []
): Confirm | undefined {
  const interrupts = action !== 'start' && server.active && !!server.busy
  if (!interrupts && !forcedReasons.length) return undefined
  const body = [...(interrupts ? ['The reply in progress will stop.'] : []), ...forcedReasons].join(' ')
  if (forcedReasons.length) {
    const verb = action === 'start' ? 'Start' : 'Load'
    return { title: 'Memory is low', body, button: `${verb} anyway` }
  }
  return action === 'stop'
    ? { title: `Stop ${server.label}?`, body, button: 'Stop' }
    : { title: `Change the model on ${server.label}?`, body, button: 'Load' }
}

/** A short name for a model file: `sub/My-Model-Q4.gguf` → `my-model-q4`. */
export function suggestKey(file: string): string {
  return (file.split('/').pop() ?? file)
    .replace(/\.gguf$/i, '')
    .replace(/-\d{5}-of-\d{5}$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|-+$/g, '')
}

async function failure(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => ({}))) as { error?: string }
  return new Error(body.error ?? 'Something went wrong. Try again.')
}

export async function fetchLocalModels(): Promise<LocalModelsState> {
  const res = await apiFetch('/api/local-models')
  if (!res.ok) throw await failure(res)
  return res.json()
}

async function post(path: string, body: unknown): Promise<void> {
  const res = await apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!res.ok) throw await failure(res)
}

const serverPath = (id: string, action: string) => `/api/local-models/servers/${encodeURIComponent(id)}/${action}`

export const startServer = (id: string, force = false) => post(serverPath(id, 'start'), { force })
export const stopServer = (id: string) => post(serverPath(id, 'stop'), {})
export const loadModel = (id: string, model: string, force = false) => post(serverPath(id, 'load'), { model, force })
export const addModel = (input: { key: string; file: string; label: string; ctx: number; basedOn?: string }) =>
  post('/api/local-models/models', input)
