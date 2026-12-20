import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaults, type SovereignConfig } from '@sovereign/config'
import {
  buildImageCommand,
  createImageQueue,
  deriveEditSize,
  formatImageDone,
  formatImageFailed,
  resolveImageParams,
  type ImageGenConfig
} from './image-gen.js'
import { parseImageSize } from './image-size.js'

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-sd-cli.mjs')

/** A PNG header with a size: all the reference check reads. */
function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12, 'latin1')
  b.writeUInt32BE(width, 16)
  b.writeUInt32BE(height, 20)
  return b
}

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Real config shape: the fake sd-cli run by node, no scope wrapper beyond that. */
function cfg(over: Partial<ImageGenConfig> = {}): ImageGenConfig {
  return {
    ...structuredClone(defaults.imageGen),
    enabled: true,
    binary: FAKE,
    wrapper: [process.execPath],
    libraryPath: '/opt/lib',
    models: {
      diffusion: '/m/diffusion.gguf',
      textEncoder: '/m/enc.gguf',
      visionEncoder: '/m/vision.gguf',
      vae: '/m/vae.st'
    },
    outputDir: path.join(dir, 'out'),
    ...over
  }
}

function reference(w: number, h: number, name = 'ref.png'): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, pngHeader(w, h))
  return file
}

describe('config defaults', () => {
  it('imageGen is off, with the systemd scope wrapper and a 20 minute limit', () => {
    const d: SovereignConfig['imageGen'] = defaults.imageGen
    expect(d.enabled).toBe(false)
    expect(d.wrapper).toEqual([
      'systemd-run',
      '--user',
      '--scope',
      '-q',
      '-p',
      'MemoryMax=24G',
      '-p',
      'MemorySwapMax=0'
    ])
    expect(d.timeoutMs).toBe(1_200_000)
    expect(d.defaults).toEqual({ steps: 20, cfgScale: 6, sampler: 'euler' })
  })
})

describe('image size', () => {
  it('reads PNG, JPEG and WebP headers, and nothing else', () => {
    expect(parseImageSize(pngHeader(1824, 1024))).toEqual({ width: 1824, height: 1024, format: 'png' })
    // SOI, APP0 (length 4), SOF0 with height 600 and width 800.
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0x02, 0x58, 0x03, 0x20, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0
    ])
    expect(parseImageSize(jpeg)).toEqual({ width: 800, height: 600, format: 'jpeg' })
    const vp8x = Buffer.alloc(30)
    vp8x.write('RIFF', 0, 'latin1')
    vp8x.write('WEBP', 8, 'latin1')
    vp8x.write('VP8X', 12, 'latin1')
    vp8x.writeUIntLE(639, 24, 3)
    vp8x.writeUIntLE(479, 27, 3)
    expect(parseImageSize(vp8x)).toEqual({ width: 640, height: 480, format: 'webp' })
    expect(parseImageSize(Buffer.from('not an image at all, just text'))).toBeNull()
  })
})

describe('edit size', () => {
  it('keeps the aspect ratio at about one megapixel, in multiples of 32', () => {
    expect(deriveEditSize({ width: 1824, height: 1024 }, 2_097_152)).toEqual([1376, 768])
    expect(deriveEditSize({ width: 1000, height: 1000 }, 2_097_152)).toEqual([1024, 1024])
    expect(deriveEditSize({ width: 512, height: 512 }, 2_097_152)).toEqual([1024, 1024])
    const [w, h] = deriveEditSize({ width: 3000, height: 700 }, 2_097_152)
    expect(w % 32).toBe(0)
    expect(h % 32).toBe(0)
    expect(w / h).toBeGreaterThan(4)
  })

  it('stays within maxPixels', () => {
    const [w, h] = deriveEditSize({ width: 1824, height: 1024 }, 500_000)
    expect(w * h).toBeLessThanOrEqual(500_000)
    expect(w % 32).toBe(0)
  })
})

describe('resolveImageParams', () => {
  it('text-to-image defaults to 1024x1024, the config steps and cfg, and a random seed', () => {
    const p = resolveImageParams({ prompt: ' a red fox ' }, cfg(), () => 77)
    expect(p).toEqual({
      prompt: 'a red fox',
      width: 1024,
      height: 1024,
      seed: 77,
      steps: 20,
      cfgScale: 6,
      sampler: 'euler'
    })
  })

  it('an edit takes the reference aspect ratio when no size is given, or completes one side', () => {
    const ref = reference(1824, 1024)
    const p = resolveImageParams({ prompt: 'x', reference: ref }, cfg())
    expect([p.width, p.height]).toEqual([1376, 768])
    expect(p.reference).toBe(ref)
    const q = resolveImageParams({ prompt: 'x', reference: ref, width: 960 }, cfg())
    expect([q.width, q.height]).toEqual([960, 544])
    const r = resolveImageParams({ prompt: 'x', reference: ref, width: 640, height: 640 }, cfg())
    expect([r.width, r.height]).toEqual([640, 640])
  })

  it('refuses sizes off the 32 grid, over the pixel cap, and other bad numbers', () => {
    expect(() => resolveImageParams({ prompt: 'x', width: 1000, height: 1024 }, cfg())).toThrow(/multiple of 32/)
    expect(() => resolveImageParams({ prompt: 'x', width: 0, height: 1024 }, cfg())).toThrow(/multiple of 32/)
    expect(() => resolveImageParams({ prompt: 'x', width: 2048, height: 2048 }, cfg())).toThrow(/most allowed/)
    expect(() => resolveImageParams({ prompt: 'x', width: 1024, height: 1024 }, cfg({ maxPixels: 4096 }))).toThrow(
      /most allowed/
    )
    expect(() => resolveImageParams({ prompt: 'x', steps: 0 }, cfg())).toThrow(/steps/)
    expect(() => resolveImageParams({ prompt: 'x', cfgScale: -1 }, cfg())).toThrow(/cfgScale/)
    expect(() => resolveImageParams({ prompt: 'x', seed: -3 }, cfg())).toThrow(/seed/)
    expect(() => resolveImageParams({ prompt: '  ' }, cfg())).toThrow(/prompt/)
  })

  it('refuses a reference that is relative, missing, a directory or not an image', () => {
    expect(() => resolveImageParams({ prompt: 'x', reference: 'ref.png' }, cfg())).toThrow(/absolute/)
    expect(() => resolveImageParams({ prompt: 'x', reference: path.join(dir, 'nope.png') }, cfg())).toThrow(
      /does not exist/
    )
    expect(() => resolveImageParams({ prompt: 'x', reference: dir }, cfg())).toThrow(/not a file/)
    const text = path.join(dir, 'a.png')
    fs.writeFileSync(text, 'hello, not a picture at all')
    expect(() => resolveImageParams({ prompt: 'x', reference: text }, cfg())).toThrow(/not a PNG, JPEG or WebP/)
  })

  it('refuses when disabled or when a path the job needs is unset; an edit also needs the vision encoder', () => {
    expect(() => resolveImageParams({ prompt: 'x' }, cfg({ enabled: false }))).toThrow(/disabled/)
    expect(() => resolveImageParams({ prompt: 'x' }, cfg({ binary: '' }))).toThrow(/imageGen\.binary/)
    const noVision = cfg({ models: { ...cfg().models, visionEncoder: '' } })
    expect(() => resolveImageParams({ prompt: 'x' }, noVision)).not.toThrow()
    expect(() => resolveImageParams({ prompt: 'x', reference: reference(64, 64) }, noVision)).toThrow(/visionEncoder/)
  })
})

describe('buildImageCommand', () => {
  const base = { prompt: 'a fox', width: 512, height: 256, seed: 5, steps: 8, cfgScale: 4.5, sampler: 'euler' }

  it('text-to-image: no -r, no --llm_vision; LD_LIBRARY_PATH from config', () => {
    const c = buildImageCommand(cfg({ wrapper: [], binary: '/bin/sd-cli' }), base, '/out/a.png', { PATH: '/usr/bin' })
    expect(c.command).toBe('/bin/sd-cli')
    expect(c.args).toEqual([
      '--diffusion-model',
      '/m/diffusion.gguf',
      '--vae',
      '/m/vae.st',
      '--llm',
      '/m/enc.gguf',
      '-p',
      'a fox',
      '--cfg-scale',
      '4.5',
      '--sampling-method',
      'euler',
      '--steps',
      '8',
      '-W',
      '512',
      '-H',
      '256',
      '--seed',
      '5',
      '-o',
      '/out/a.png'
    ])
    expect(c.args).not.toContain('-r')
    expect(c.args).not.toContain('--llm_vision')
    expect(c.env).toEqual({ PATH: '/usr/bin', LD_LIBRARY_PATH: '/opt/lib' })
  })

  it('an edit adds --llm_vision and -r', () => {
    const c = buildImageCommand(cfg({ wrapper: [] }), { ...base, reference: '/in/ref.png' }, '/out/a.png', {})
    const i = c.args.indexOf('--llm_vision')
    expect(c.args.slice(i, i + 4)).toEqual(['--llm_vision', '/m/vision.gguf', '-r', '/in/ref.png'])
  })

  it('the wrapper comes first, as the command and its arguments', () => {
    const wrapper = ['systemd-run', '--user', '--scope', '-q', '-p', 'MemoryMax=24G', '-p', 'MemorySwapMax=0']
    const c = buildImageCommand(cfg({ wrapper, binary: '/bin/sd-cli' }), base, '/out/a.png', {})
    expect(c.command).toBe('systemd-run')
    expect(c.args.slice(0, 7)).toEqual(wrapper.slice(1))
    expect(c.args[7]).toBe('/bin/sd-cli')
  })

  it('leaves LD_LIBRARY_PATH alone when config sets none', () => {
    const c = buildImageCommand(cfg({ libraryPath: '', wrapper: [] }), base, '/o.png', { LD_LIBRARY_PATH: '/x' })
    expect(c.env.LD_LIBRARY_PATH).toBe('/x')
  })
})

describe('messages', () => {
  it('done and failed texts', () => {
    const p = { prompt: 'x', width: 512, height: 512, seed: 42, steps: 8, cfgScale: 6, sampler: 'euler' }
    expect(formatImageDone('img-1', '/data/images/2026-12-20/img-1.png', p, 181)).toBe(
      '[Image done: img-1] /data/images/2026-12-20/img-1.png (512x512, 181 s, seed 42)'
    )
    expect(formatImageFailed('img-2', 'sd-cli exited with code 3', 'out of memory\n')).toBe(
      '[Image failed: img-2] sd-cli exited with code 3\n\nstderr (tail):\n\n```\nout of memory\n```'
    )
    expect(formatImageFailed('img-3', 'timed out')).toBe('[Image failed: img-3] timed out')
  })
})

describe('image queue', () => {
  function setup(over: Partial<ImageGenConfig> = {}) {
    const log = path.join(dir, 'fake.log')
    process.env.FAKE_SD_LOG = log
    const sent: Array<[string, string]> = []
    let n = 0
    const queue = createImageQueue({
      config: () => cfg(over),
      dataDir: path.join(dir, 'data'),
      notify: (thread, text) => {
        sent.push([thread, text])
      },
      newId: () => `img-${++n}`,
      now: () => Date.now()
    })
    const events = () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : []
    /** Waits until `n` end messages arrived: the queue's only output. */
    const delivered = (n: number) => vi.waitFor(() => expect(sent).toHaveLength(n), { timeout: 25_000, interval: 20 })
    return { queue, sent, events, delivered }
  }
  afterEach(() => {
    delete process.env.FAKE_SD_LOG
  })

  it('runs a job, writes <id>.png and <id>.json next to it, and tells the thread', async () => {
    const { queue, sent, events, delivered } = setup()
    const r = queue.submit({ threadKey: 'thread-a', prompt: 'a fox', seed: 9, steps: 4 })
    expect(r).toMatchObject({ jobId: 'img-1', queuePosition: 0, width: 1024, height: 1024, seed: 9, steps: 4 })
    const day = new Date().toISOString().slice(0, 10)
    expect(r.outputPath).toBe(path.join(dir, 'out', day, 'img-1.png'))
    await delivered(1)
    expect(sent[0][0]).toBe('thread-a')
    expect(sent[0][1]).toMatch(/^\[Image done: img-1\] .*img-1\.png \(1024x1024, \d+ s, seed 9\)$/)
    expect(fs.readFileSync(r.outputPath).subarray(1, 4).toString()).toBe('PNG')
    const side = JSON.parse(fs.readFileSync(r.outputPath.replace('.png', '.json'), 'utf8'))
    expect(side).toMatchObject({
      id: 'img-1',
      status: 'done',
      thread: 'thread-a',
      params: { prompt: 'a fox', seed: 9, steps: 4 }
    })
    // The process got the flags and the library path from config.
    const start = events()[0]
    expect(start.ld).toBe('/opt/lib')
    expect(start.args).toContain('--diffusion-model')
  })

  it('with no outputDir it writes under <dataDir>/images/<date>', async () => {
    const { queue, delivered } = setup({ outputDir: '' })
    const r = queue.submit({ threadKey: 't', prompt: 'x' })
    expect(r.outputPath.startsWith(path.join(dir, 'data', 'images') + path.sep)).toBe(true)
    await delivered(1)
    expect(fs.existsSync(r.outputPath)).toBe(true)
  })

  it('runs one job at a time, in submit order, and reports the queue position', async () => {
    const { queue, sent, events, delivered } = setup()
    const a = queue.submit({ threadKey: 't1', prompt: 'one [wait=300]' })
    const b = queue.submit({ threadKey: 't2', prompt: 'two [wait=50]' })
    const c = queue.submit({ threadKey: 't1', prompt: 'three [wait=50]' })
    expect([a.queuePosition, b.queuePosition, c.queuePosition]).toEqual([0, 1, 2])
    await delivered(3)
    const ev = events().map((e) => `${e.event}:${path.basename(e.out)}`)
    // Never two starts in a row: each job ends before the next starts.
    expect(ev).toEqual([
      'start:img-1.png',
      'end:img-1.png',
      'start:img-2.png',
      'end:img-2.png',
      'start:img-3.png',
      'end:img-3.png'
    ])
    expect(sent.map(([t, s]) => `${t} ${s.slice(0, 19)}`)).toEqual([
      't1 [Image done: img-1]',
      't2 [Image done: img-2]',
      't1 [Image done: img-3]'
    ])
  })

  it('a failing job reports its stderr and does not block the next', async () => {
    const { queue, sent, delivered } = setup()
    const bad = queue.submit({ threadKey: 't', prompt: 'boom [fail]' })
    queue.submit({ threadKey: 't', prompt: 'fine' })
    await delivered(2)
    expect(sent[0][1]).toMatch(
      /^\[Image failed: img-1\] sd-cli exited with code 3\n\nstderr \(tail\):\n\n```\n\[ERROR\] fake sd-cli: out of memory\n```$/
    )
    expect(sent[1][1]).toMatch(/^\[Image done: img-2\]/)
    expect(fs.existsSync(bad.outputPath)).toBe(false)
    expect(JSON.parse(fs.readFileSync(bad.outputPath.replace('.png', '.json'), 'utf8'))).toMatchObject({
      status: 'failed'
    })
  })

  it('a clean exit that wrote no file is a failure', async () => {
    const { queue, sent, delivered } = setup()
    queue.submit({ threadKey: 't', prompt: 'x [nowrite]' })
    await delivered(1)
    expect(sent[0][1]).toBe('[Image failed: img-1] sd-cli exited without writing the image')
  })

  it('a binary that cannot start is a failure, not a crash', async () => {
    const { queue, sent, delivered } = setup({ wrapper: [], binary: path.join(dir, 'missing-sd-cli') })
    queue.submit({ threadKey: 't', prompt: 'x' })
    await delivered(1)
    expect(sent[0][1]).toMatch(/^\[Image failed: img-1\] could not start: /)
  })

  it('kills a job past the timeout and moves on', async () => {
    const { queue, sent, delivered } = setup({ timeoutMs: 1000 })
    const t0 = Date.now()
    queue.submit({ threadKey: 't', prompt: 'forever [slow]' })
    queue.submit({ threadKey: 't', prompt: 'after' })
    await delivered(2)
    expect(Date.now() - t0).toBeLessThan(20_000)
    expect(sent[0][1]).toBe('[Image failed: img-1] timed out after 1 s and was killed')
    expect(sent[1][1]).toMatch(/^\[Image done: img-2\]/)
  }, 30_000)

  it('rejects an invalid call at once and queues nothing', () => {
    const { queue } = setup()
    expect(() => queue.submit({ threadKey: 't', prompt: 'x', width: 100, height: 100 })).toThrow(/multiple of 32/)
    // Nothing was queued: the next job starts at once.
    expect(queue.submit({ threadKey: 't', prompt: 'x' }).queuePosition).toBe(0)
  })

  it('a delivery error does not stop the queue', async () => {
    let calls = 0
    const queue = createImageQueue({
      config: () => cfg(),
      dataDir: dir,
      notify: () => {
        calls++
        throw new Error('thread gone')
      }
    })
    queue.submit({ threadKey: 't', prompt: 'a' })
    queue.submit({ threadKey: 't', prompt: 'b' })
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 25_000, interval: 20 })
  })
})
