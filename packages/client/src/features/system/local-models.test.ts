import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  confirmFor,
  gb,
  loadModel,
  modelChoice,
  operationNotice,
  serverStatus,
  startChoice,
  suggestKey,
  usedPercent,
  type LocalModelsState,
  type ModelState,
  type Operation,
  type ServerState
} from './local-models.js'

const server = (over: Partial<ServerState> = {}): ServerState => ({
  id: 'main',
  label: 'Main',
  port: 9090,
  unit: 'model.service',
  protected: false,
  installed: true,
  active: true,
  healthy: true,
  modelKey: 'a',
  model: 'Model A',
  memoryBytes: null,
  ...over
})

const model = (over: Partial<ModelState> = {}): ModelState => ({
  key: 'b',
  label: 'Model B',
  sizeBytes: 5 * 1024 ** 3,
  ctx: 8192,
  missing: false,
  fit: { main: { reasons: [], forceable: false } },
  ...over
})

const op = (over: Partial<Operation> = {}): Operation => ({
  id: 'load-1',
  serverId: 'main',
  action: 'load',
  model: 'b',
  phase: 'loading',
  startedAt: '2026-01-01T00:00:00Z',
  elapsedSec: 12,
  ...over
})

const state: LocalModelsState = {
  servers: [server()],
  machine: { ramTotal: 100, ramAvailable: 50 },
  models: [model()],
  unregistered: []
}

afterEach(() => vi.unstubAllGlobals())

describe('local models tab', () => {
  it('formats memory', () => {
    expect(gb(5 * 1024 ** 3)).toBe('5.0 GB')
    expect(gb(64 * 1024 ** 3)).toBe('64 GB')
    expect(gb(-1)).toBe('0.0 GB')
    expect(usedPercent(25, 100)).toBe(75)
    expect(usedPercent(200, 100)).toBe(0)
    expect(usedPercent(0, 0)).toBe(0)
  })

  it('names what a server is doing', () => {
    expect(serverStatus(server()).text).toBe('Running')
    expect(serverStatus(server({ busy: true })).text).toBe('Busy')
    expect(serverStatus(server({ healthy: false })).text).toBe('Starting')
    expect(serverStatus(server({ active: false })).text).toBe('Stopped')
    expect(serverStatus(server({ installed: false, active: false })).text).toBe('Not set up')
    expect(serverStatus(server(), op()).text).toBe('Loading')
    expect(serverStatus(server(), op({ phase: 'restoring' })).text).toBe('Restoring')
    expect(serverStatus(server(), op({ action: 'stop', phase: 'working' })).text).toBe('Stopping')
    expect(serverStatus(server(), op({ serverId: 'other' })).text).toBe('Running')
    expect(serverStatus(server(), op({ phase: 'done' })).text).toBe('Running')
  })

  it('reports a change in progress or failed, and nothing when it worked', () => {
    expect(operationNotice(op(), state)).toEqual({ text: 'Loading Model B on Main · 12s', failed: false })
    expect(operationNotice(op({ phase: 'failed', error: 'It stopped.' }), state)).toEqual({
      text: "Couldn't load Model B on Main. It stopped.",
      failed: true
    })
    expect(operationNotice(op({ phase: 'done' }), state)).toBeUndefined()
    expect(operationNotice(undefined, state)).toBeUndefined()
  })

  it('offers a model by whether it fits', () => {
    expect(modelChoice(model(), server())).toEqual({ loaded: false, disabled: false, forced: false, reasons: [] })
    expect(modelChoice(model({ key: 'a' }), server())).toMatchObject({ loaded: true, disabled: true })
    // The key a stopped unit names is not loaded.
    expect(modelChoice(model({ key: 'a' }), server({ active: false }))).toMatchObject({ loaded: false })
    const low = { main: { reasons: ['Low.'], forceable: true } }
    expect(modelChoice(model({ fit: low }), server())).toMatchObject({ disabled: false, forced: true })
    const no = { main: { reasons: ['Too large.'], forceable: false } }
    expect(modelChoice(model({ fit: no }), server())).toEqual({
      loaded: false,
      disabled: true,
      forced: false,
      reasons: ['Too large.']
    })
    expect(modelChoice(model({ missing: true }), server())).toMatchObject({ disabled: true })
  })

  it('never offers to force a locked server', () => {
    const startFit = { reasons: ['Low.'], forceable: true }
    expect(startChoice(server({ active: false, startFit }))).toMatchObject({ disabled: false, forced: true })
    expect(startChoice(server({ active: false, startFit, protected: true }))).toMatchObject({
      disabled: true,
      forced: false
    })
  })

  it('asks first when a reply is running or memory is low', () => {
    expect(confirmFor(server(), 'stop')).toBeUndefined()
    expect(confirmFor(server({ busy: true }), 'stop')).toMatchObject({ title: 'Stop Main?', button: 'Stop' })
    expect(confirmFor(server({ busy: true }), 'load')).toMatchObject({ button: 'Load' })
    expect(confirmFor(server(), 'load', ['Needs more.'])).toEqual({
      title: 'Memory is low',
      body: 'Needs more.',
      button: 'Load anyway'
    })
  })

  it('suggests a short name from a file name', () => {
    expect(suggestKey('sub/My Model-Q4.gguf')).toBe('my-model-q4')
    expect(suggestKey('Big-00001-of-00003.gguf')).toBe('big')
    expect(suggestKey('_x_.gguf')).toBe('x_')
  })

  it("passes the server's reason on when it refuses", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Main is locked.' }), { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    await expect(loadModel('main', 'b', true)).rejects.toThrow('Main is locked.')
    expect(fetch.mock.calls[0]![0]).toContain('/api/local-models/servers/main/load')
    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ model: 'b', force: true })
  })
})
