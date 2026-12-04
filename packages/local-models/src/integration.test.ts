// Against the real systemd user manager and a real llama-server, on a
// test-named unit and a free port. Runs only with SOVEREIGN_TEST_LOCAL_MODELS
// set to a models.json whose `server_bin` and `models_dir` it may use, and
// SOVEREIGN_TEST_LOCAL_MODELS_FILES to two small GGUF files under that
// `models_dir`, comma separated. It reads that registry and writes its own copy.
// SOVEREIGN_TEST_LLAMA_SERVER overrides the registry's `server_bin`.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { LocalModelsConfig } from '@sovereign/config'
import { createLocalModels, type LocalModels } from './manager.js'
import { readRegistry } from './registry.js'

const source = process.env.SOVEREIGN_TEST_LOCAL_MODELS
const files = (process.env.SOVEREIGN_TEST_LOCAL_MODELS_FILES ?? '').split(',').filter(Boolean)

const systemctl = (...args: string[]) => execFileSync('systemctl', ['--user', ...args], { encoding: 'utf8' })

const hasSystemd = (() => {
  try {
    systemctl('show-environment')
    return true
  } catch {
    return false
  }
})()

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })

describe.skipIf(!source || files.length < 2 || !hasSystemd)('local models on real systemd', () => {
  const unit = `sovereign-test-model-${process.pid}.service`
  const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user')
  const unitPath = path.join(unitDir, unit)
  let dir: string
  let port: number
  let models: LocalModels

  beforeAll(async () => {
    if (fs.existsSync(unitPath)) throw new Error(`${unit} already exists`)
    const real = readRegistry(source!)
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-models-it-'))
    const registryFile = path.join(dir, 'models.json')
    fs.writeFileSync(
      registryFile,
      JSON.stringify({
        models_dir: real.models_dir,
        server_bin: process.env.SOVEREIGN_TEST_LLAMA_SERVER ?? real.server_bin,
        // CPU only and a short context: nothing taken from the GPU.
        common_flags: '--host 127.0.0.1 -ngl 0 --device none',
        models: {
          first: { file: files[0], label: 'First', ctx_default: 512 },
          second: { file: files[1], label: 'Second', ctx_default: 512 }
        }
      })
    )
    port = await freePort()
    const config: LocalModelsConfig = {
      registry: registryFile,
      servers: [{ id: 'test', label: 'Test', port, unit, memoryMax: '4G' }],
      // The model is under 1 GB; the machine's spare-memory rule is not what is tested here.
      rules: {
        sizeFactor: 1.5,
        keepRamFreeGiB: 8,
        gttHeadroomGiB: 1,
        gttReserveGiB: 1,
        bigModelGiB: 10,
        soloModelGiB: 50
      },
      loadTimeoutSec: 90
    }
    models = createLocalModels({ config: () => config, unitDir, log: (m) => console.log(m) })
  })

  afterAll(async () => {
    await models?.dispose()
    // Only what this test made: its own unit, drop-in and temporary folder.
    try {
      systemctl('stop', unit)
    } catch {
      // Never started.
    }
    fs.rmSync(unitPath, { force: true })
    fs.rmSync(`${unitPath}.d`, { recursive: true, force: true })
    systemctl('daemon-reload')
    try {
      systemctl('reset-failed', unit)
    } catch {
      // Nothing failed.
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  const state = async () => (await models.state()).servers[0]!
  const finish = async (started: Promise<{ done: Promise<void> }>) => {
    await (
      await started
    ).done
    expect(models.operation()).toMatchObject({ phase: 'done' })
  }

  it('loads one model, then another, stops, starts and stops again', async () => {
    expect(await state()).toMatchObject({ installed: false, active: false })

    await finish(models.load('test', { model: 'first' }))
    expect(await state()).toMatchObject({ active: true, healthy: true, modelKey: 'first', busy: false })
    expect((await state()).memoryBytes).toBeGreaterThan(0)
    expect(systemctl('show', unit, '-p', 'MemoryMax,MemorySwapMax')).toContain(`MemoryMax=${4 * 1024 ** 3}`)
    expect(systemctl('show', unit, '-p', 'MemorySwapMax')).toContain('MemorySwapMax=0')
    expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true)

    await finish(models.load('test', { model: 'second' }))
    expect(await state()).toMatchObject({ healthy: true, modelKey: 'second' })
    const props = (await (await fetch(`http://127.0.0.1:${port}/props`)).json()) as { model_path: string }
    expect(props.model_path.endsWith(files[1]!)).toBe(true)

    await finish(models.stop('test'))
    expect(await state()).toMatchObject({ active: false, healthy: false, modelKey: 'second' })

    await finish(models.start('test'))
    expect(await state()).toMatchObject({ healthy: true, modelKey: 'second' })
    await finish(models.stop('test'))
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow()
  }, 240_000)

  it('puts the old model back when a new one cannot load', async () => {
    await finish(models.load('test', { model: 'first' }))
    const before = fs.readFileSync(unitPath, 'utf8')
    // A registry entry whose file is not a model: llama-server exits.
    const registryFile = path.join(dir, 'models.json')
    const raw = JSON.parse(fs.readFileSync(registryFile, 'utf8'))
    const bad = path.join(dir, 'bad.gguf')
    fs.writeFileSync(bad, 'not a model')
    raw.models.bad = { file: bad, label: 'Bad', ctx_default: 512 }
    fs.writeFileSync(registryFile, JSON.stringify(raw))

    await (
      await models.load('test', { model: 'bad' })
    ).done
    expect(models.operation()).toMatchObject({ phase: 'failed' })
    expect(fs.readFileSync(unitPath, 'utf8')).toBe(before)
    await expect.poll(async () => (await state()).healthy, { timeout: 60_000, interval: 500 }).toBe(true)
    expect((await state()).modelKey).toBe('first')
  }, 240_000)
})
