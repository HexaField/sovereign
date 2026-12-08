import { describe, it, expect, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import fs from 'node:fs'
import path from 'node:path'
import { createLocalModels, type LocalModelsOptions } from './manager.js'
import { createLocalModelsRoutes } from './routes.js'
import { createSystemd } from './systemd.js'
import { processGttBytes, readMachineMemory } from './machine.js'
import { fakeSystemd, fixture, writeGguf } from './testing.js'
import { execStartWords, flagValue } from './unit.js'
import { GIB } from './rules.js'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const unitFor = (model: string) => `[Service]\nExecStart=/opt/llama-server --model ${model} --ctx-size 4096\n`

/** Main stopped with `small`, the protected voice server running `voice`. */
function setup(options: { ram?: number; gtt?: number; busy?: number[]; sizes?: Record<string, number> } = {}) {
  const f = fixture(options.sizes)
  made.push(f.root)
  fs.writeFileSync(path.join(f.unitDir, 'main.service'), unitFor(path.join(f.modelsDir, 'small.gguf')))
  fs.writeFileSync(path.join(f.unitDir, 'voice.service'), unitFor(path.join(f.modelsDir, 'voice.gguf')))
  const fake = fakeSystemd(f.unitDir, { 'voice.service': { active: 'active', sub: 'running' } })
  const events: Array<[string, any]> = []
  const manager: LocalModelsOptions = {
    config: () => f.config,
    systemd: fake.systemd,
    fetch: fake.fetchFor({ 19001: 'main.service', 19002: 'voice.service' }, options.busy),
    machine: () => ({
      ramTotal: 128 * GIB,
      ramAvailable: (options.ram ?? 80) * GIB,
      gttTotal: 64 * GIB,
      gttFree: (options.gtt ?? 40) * GIB
    }),
    processGtt: () => 0,
    unitDir: f.unitDir,
    emit: (type, payload) => events.push([type, payload]),
    pollMs: 5
  }
  const models = createLocalModels(manager)
  const app = express()
  app.use(createLocalModelsRoutes(models))
  const read = (name: string) => fs.readFileSync(path.join(f.unitDir, name), 'utf8')
  const loaded = () => path.basename(flagValue(execStartWords(read('main.service')), '--model')!)
  const server = async (id: string) => (await models.state()).servers.find((s) => s.id === id)!
  return { ...f, ...fake, models, app, events, read, loaded, server }
}

const run = async (started: Promise<{ done: Promise<void> }>) => (await started).done

describe('state', () => {
  it('shows each server, the memory and the models with their fit', async () => {
    const t = setup({ busy: [19002] })
    writeGguf(path.join(t.modelsDir, 'new.gguf'), 1000)
    const state = await t.models.state()
    expect(state.servers).toMatchObject([
      { id: 'main', active: false, healthy: false, installed: true, modelKey: 'small', model: 'small label' },
      { id: 'voice', protected: true, active: true, healthy: true, busy: true, modelKey: 'voice', memoryBytes: GIB }
    ])
    expect(state.servers[0]!.startFit).toEqual({ reasons: [], forceable: false })
    expect(state.machine.gttFree).toBe(40 * GIB)
    expect(state.models.map((m) => [m.key, m.sizeBytes / GIB, m.missing])).toEqual([
      ['small', 2, false],
      ['coder', 5, false],
      ['voice', 4, false]
    ])
    expect(Object.keys(state.models[0]!.fit)).toEqual(['main'])
    expect(state.unregistered).toEqual([{ file: 'new.gguf', sizeBytes: 1000 }])
    expect(state.operation).toBeUndefined()
  })

  it('says why a model does not fit', async () => {
    const t = setup({ ram: 45 })
    const coder = (await t.models.state()).models.find((m) => m.key === 'coder')!
    expect(coder.fit.main!.forceable).toBe(true)
    expect(coder.fit.main!.reasons[0]).toMatch(/Needs 7.5 GB of memory/)
  })

  it('reports a missing model list and still shows the servers', async () => {
    const t = setup()
    fs.rmSync(t.registryFile)
    const state = await t.models.state()
    expect(state.registryError).toBe('No model list found.')
    expect(state.models).toEqual([])
    expect(state.servers[1]).toMatchObject({ healthy: true, model: 'voice.gguf' })
  })
})

describe('load', () => {
  it('writes the unit and the memory drop-in, restarts, waits and records the active model', async () => {
    const t = setup()
    const { operation, done } = await t.models.load('main', { model: 'coder' })
    expect(operation).toMatchObject({ action: 'load', serverId: 'main', model: 'coder' })
    await done
    expect(t.models.operation()).toMatchObject({ phase: 'done' })
    expect(t.loaded()).toBe('coder.gguf')
    expect(t.read('main.service')).toContain('Conflicts=other.service')
    expect(t.read('main.service')).toContain('--port 19001')
    expect(t.read('main.service.d/memory.conf')).toContain('MemoryMax=8G\nMemorySwapMax=0')
    expect(t.calls).toEqual(['daemon-reload', 'reset-failed main.service', 'restart main.service'])
    expect(JSON.parse(fs.readFileSync(t.registryFile, 'utf8')).active).toBe('coder')
    expect(await t.server('main')).toMatchObject({ healthy: true, modelKey: 'coder' })
    expect(t.events.map(([type, p]) => `${type} ${p.phase ?? p.ok}`)).toEqual([
      'local-models.operation working',
      'local-models.operation loading',
      'local-models.operation done',
      'local-models.changed true'
    ])
  })

  it('puts the old model back when the new one dies', async () => {
    const t = setup()
    await run(t.models.load('main', { model: 'small' }))
    const before = t.read('main.service')
    t.crashes.add('coder.gguf')
    await run(t.models.load('main', { model: 'coder' }))
    expect(t.models.operation()).toMatchObject({
      phase: 'failed',
      error: expect.stringMatching(/stopped while loading/)
    })
    expect(t.read('main.service')).toBe(before)
    expect(await t.server('main')).toMatchObject({ healthy: true, modelKey: 'small' })
    expect(JSON.parse(fs.readFileSync(t.registryFile, 'utf8')).active).toBe('small')
    // The lock is free again.
    await run(t.models.load('main', { model: 'voice' }))
    expect(t.models.operation()).toMatchObject({ phase: 'done' })
  })

  it('leaves a stopped server stopped, and removes files it added, when the load fails', async () => {
    const t = setup()
    t.crashes.add('coder.gguf')
    await run(t.models.load('main', { model: 'coder' }))
    expect(t.loaded()).toBe('small.gguf')
    expect(fs.existsSync(path.join(t.unitDir, 'main.service.d/memory.conf'))).toBe(false)
    expect(t.calls.slice(-1)[0]).toBe('stop main.service')
  })

  it('stops waiting at the timeout', async () => {
    const t = setup()
    t.config.loadTimeoutSec = 0.05
    const silent = createLocalModels({
      config: () => t.config,
      systemd: t.systemd,
      fetch: (async () => new Response('', { status: 503 })) as typeof fetch,
      machine: () => ({ ramTotal: 128 * GIB, ramAvailable: 80 * GIB }),
      processGtt: () => 0,
      unitDir: t.unitDir,
      pollMs: 5
    })
    await run(silent.load('main', { model: 'coder' }))
    expect(silent.operation()).toMatchObject({ phase: 'failed', error: expect.stringMatching(/did not load within/) })
    expect(t.loaded()).toBe('small.gguf')
  })

  it('refuses a model that does not fit, unless forced', async () => {
    const t = setup({ gtt: 10 })
    await expect(t.models.load('main', { model: 'coder' })).rejects.toMatchObject({ status: 409, forceable: true })
    expect(t.calls).toEqual([])
    await run(t.models.load('main', { model: 'coder', force: true }))
    expect(t.loaded()).toBe('coder.gguf')
  })

  it('counts the memory the running model gives back', async () => {
    const t = setup({ gtt: 10 })
    t.units.set('main.service', { active: 'active', sub: 'running' })
    const models = createLocalModels({
      config: () => t.config,
      systemd: t.systemd,
      fetch: t.fetchFor({ 19001: 'main.service' }),
      machine: () => ({ ramTotal: 128 * GIB, ramAvailable: 80 * GIB, gttFree: 10 * GIB }),
      processGtt: (pid) => (pid === 4242 ? 3 * GIB : 0),
      unitDir: t.unitDir,
      pollMs: 5
    })
    await run(models.load('main', { model: 'coder' }))
    expect(t.loaded()).toBe('coder.gguf')
  })

  it('does not let force put two large models on the GPU', async () => {
    const t = setup({ ram: 128, gtt: 64, sizes: { small: GIB, coder: 20 * GIB, voice: 11 * GIB } })
    await expect(t.models.load('main', { model: 'coder', force: true })).rejects.toMatchObject({
      status: 409,
      forceable: false,
      message: 'Stop Voice first. Only one large model runs at a time.'
    })
    expect(t.calls).toEqual([])
  })

  it('takes one change at a time', async () => {
    const t = setup()
    const first = t.models.load('main', { model: 'coder' })
    const second = t.models.load('main', { model: 'voice' })
    await expect(second).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/in progress/) })
    await (
      await first
    ).done
    expect(t.loaded()).toBe('coder.gguf')
  })

  it('refuses an unknown model or a missing program, and frees the lock', async () => {
    const t = setup()
    await expect(t.models.load('main', { model: 'nope' })).rejects.toMatchObject({ status: 404 })
    await expect(t.models.load('main', { model: '__proto__' })).rejects.toMatchObject({ status: 404 })
    fs.rmSync(t.bin)
    await expect(t.models.load('main', { model: 'coder' })).rejects.toMatchObject({ status: 409 })
    await expect(t.models.load('main', { model: 'coder' })).rejects.toMatchObject({ message: /program/ })
  })
})

describe('start and stop', () => {
  it('starts a stopped server under a memory cap and stops it', async () => {
    const t = setup()
    await run(t.models.start('main'))
    expect(t.read('main.service.d/memory.conf')).toContain('MemorySwapMax=0')
    expect(t.calls).toEqual(['daemon-reload', 'reset-failed main.service', 'start main.service'])
    expect(await t.server('main')).toMatchObject({ healthy: true })
    await run(t.models.stop('main'))
    expect(await t.server('main')).toMatchObject({ active: false })
  })

  it('keeps a cap the unit already has', async () => {
    const t = setup()
    t.units.set('main.service', { active: 'inactive', memoryMaxBytes: GIB })
    await run(t.models.start('main'))
    expect(fs.existsSync(path.join(t.unitDir, 'main.service.d'))).toBe(false)
  })

  it('stops a server that does not come up', async () => {
    const t = setup()
    t.crashes.add('small.gguf')
    await run(t.models.start('main'))
    expect(t.models.operation()).toMatchObject({ phase: 'failed' })
    expect(t.calls.slice(-1)[0]).toBe('stop main.service')
  })

  it('checks memory before a start', async () => {
    const t = setup({ ram: 41 })
    await expect(t.models.start('main')).rejects.toMatchObject({ status: 409, forceable: true })
    await run(t.models.start('main', { force: true }))
    expect(t.models.operation()).toMatchObject({ phase: 'done' })
  })

  it('never writes to a protected unit, and ignores force for it', async () => {
    const t = setup({ ram: 41 })
    t.units.set('voice.service', { active: 'inactive' })
    await expect(t.models.start('voice', { force: true })).rejects.toMatchObject({ status: 409 })
    t.config.rules.keepRamFreeGiB = 1
    await run(t.models.start('voice'))
    expect(t.calls).toEqual(['reset-failed voice.service', 'start voice.service'])
    expect(fs.existsSync(path.join(t.unitDir, 'voice.service.d'))).toBe(false)
  })
})

describe('routes', () => {
  it('refuses to stop or load a protected server, forced or not', async () => {
    const t = setup()
    const unit = t.read('voice.service')
    for (const [action, body] of [
      ['stop', {}],
      ['stop', { force: true }],
      ['load', { model: 'coder', force: true }]
    ] as const) {
      const res = await request(t.app).post(`/api/local-models/servers/voice/${action}`).send(body)
      expect(res.status).toBe(403)
      expect(res.body.error).toMatch(/locked/)
    }
    expect(t.calls).toEqual([])
    expect(t.read('voice.service')).toBe(unit)
  })

  it('lets the config unlock a server', async () => {
    const t = setup()
    t.config.servers[1]!.protected = false
    const res = await request(t.app).post('/api/local-models/servers/voice/stop')
    expect(res.status).toBe(200)
    expect(t.calls).toEqual(['stop voice.service'])
  })

  it('answers 202 for a load, 409 with reasons for one that does not fit', async () => {
    const t = setup({ ram: 45 })
    const refused = await request(t.app).post('/api/local-models/servers/main/load').send({ model: 'coder' })
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({ forceable: true, reasons: [expect.stringMatching(/memory/)] })
    const taken = await request(t.app).post('/api/local-models/servers/main/load').send({ model: 'coder', force: true })
    expect(taken.status).toBe(202)
    expect(taken.body.operation).toMatchObject({ model: 'coder' })
    await t.models.dispose()
  })

  it('answers 404 for an unknown server and 400 without a model', async () => {
    const t = setup()
    expect((await request(t.app).post('/api/local-models/servers/nope/stop')).status).toBe(404)
    expect((await request(t.app).post('/api/local-models/servers/main/load').send({})).status).toBe(400)
  })

  it('adds a model to the list', async () => {
    const t = setup()
    writeGguf(path.join(t.modelsDir, 'new.gguf'), 1000)
    const body = { key: 'new', file: 'new.gguf', label: 'New', ctx: 4096, basedOn: '' }
    expect((await request(t.app).post('/api/local-models/models').send(body)).status).toBe(201)
    expect((await request(t.app).post('/api/local-models/models').send(body)).status).toBe(400)
    const state = await request(t.app).get('/api/local-models')
    expect(state.body.models.map((m: { key: string }) => m.key)).toContain('new')
    expect(t.events.slice(-1)[0]).toEqual(['local-models.changed', { action: 'add', model: 'new', ok: true }])
  })
})

describe('system readers', () => {
  it('parses systemctl show and passes the unit after the verb', async () => {
    const calls: string[][] = []
    const systemd = createSystemd(async (args) => {
      calls.push(args)
      return 'LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=12\nMemoryCurrent=2048\nMemoryMax=infinity\nNRestarts=1\n'
    })
    expect(await systemd.show('a.service')).toEqual({
      loaded: true,
      active: 'active',
      sub: 'running',
      pid: 12,
      memoryBytes: 2048,
      memoryMaxBytes: null,
      restarts: 1
    })
    await systemd.restart('a.service')
    expect(calls.map((c) => c.slice(0, 2))).toEqual([
      ['show', 'a.service'],
      ['restart', 'a.service']
    ])
  })

  it('reads RAM, GPU memory and the GPU memory of a process', () => {
    const t = setup()
    const put = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(t.root, file)), { recursive: true })
      fs.writeFileSync(path.join(t.root, file), text)
    }
    put('proc/meminfo', 'MemTotal:  1000 kB\nMemFree: 1 kB\nMemAvailable:   600 kB\n')
    put('drm/card1/device/mem_info_gtt_total', '5000\n')
    put('drm/card1/device/mem_info_gtt_used', '2000\n')
    put('proc/7/fdinfo/3', 'drm-client-id:\t1\ndrm-memory-gtt:\t10 KiB\n')
    put('proc/7/fdinfo/4', 'drm-client-id:\t1\ndrm-memory-gtt:\t10 KiB\n')
    put('proc/7/fdinfo/5', 'drm-client-id:\t2\ndrm-memory-gtt:\t5 KiB\n')
    put('proc/7/fdinfo/6', 'pos:\t0\n')
    const proc = path.join(t.root, 'proc')
    expect(readMachineMemory({ proc, drm: path.join(t.root, 'drm') })).toEqual({
      ramTotal: 1000 * 1024,
      ramAvailable: 600 * 1024,
      gttTotal: 5000,
      gttFree: 3000
    })
    expect(readMachineMemory({ proc, drm: path.join(t.root, 'none') }).gttFree).toBeUndefined()
    expect(processGttBytes(7, proc)).toBe(15 * 1024)
    expect(processGttBytes(0, proc)).toBe(0)
  })
})
