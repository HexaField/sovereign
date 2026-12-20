import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaults } from '@sovereign/config'
import {
  buildExtraArgs,
  buildRequestPrompt,
  createImageQueue,
  deepMerge,
  deriveEditSize,
  formatImageDone,
  formatImageFailed,
  imageEndpointUrl,
  resolveImageParams,
  type ImageGenConfig
} from './image-gen.js'
import { parseImageSize } from './image-size.js'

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

/** What the stub returns as the generated image. */
const RESULT = Buffer.concat([pngHeader(1024, 1024), Buffer.from('stub image data')])

interface Seen {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

let dir: string
let server: http.Server
let endpoint: string
let seen: Seen[]
/** Decides the answer; the default is a PNG. The prompt picks `[500]`, `[slow]`, `[wait=ms]`. */
let respond: (req: Seen, res: http.ServerResponse) => void

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-gen-'))
  seen = []
  respond = (req, res) => {
    const text = req.body.toString('latin1')
    const wait = /\[wait=(\d+)\]/.exec(text)
    const reply = () => {
      if (text.includes('[500]')) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'out of memory in the sampler' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: RESULT.toString('base64') }] }))
    }
    if (text.includes('[slow]')) return // never answers: the client's timeout must fire
    if (wait) setTimeout(reply, Number(wait[1]))
    else reply()
  }
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const s = { method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) }
      seen.push(s)
      respond(s, res)
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  endpoint = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise((r) => server.close(r))
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Real config shape, pointed at the stub. */
function cfg(over: Partial<ImageGenConfig> = {}): ImageGenConfig {
  return {
    ...structuredClone(defaults.imageGen),
    enabled: true,
    endpoint,
    outputDir: path.join(dir, 'out'),
    ...over
  }
}

function reference(w: number, h: number, name = 'ref.png'): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, pngHeader(w, h))
  return file
}

/** The `<sd_cpp_extra_args>` JSON of a request body (JSON or multipart). */
function extraArgsOf(s: Seen): any {
  const m = /<sd_cpp_extra_args>(.*?)<\/sd_cpp_extra_args>/s.exec(s.body.toString('latin1'))
  expect(m).not.toBeNull()
  return JSON.parse(m![1].replace(/\\"/g, '"').replace(/\\\\/g, '\\'))
}

describe('config defaults', () => {
  it('imageGen is off with no endpoint, and names no machine, binary or path', () => {
    const d = defaults.imageGen
    expect(d.enabled).toBe(false)
    expect(d.endpoint).toBe('')
    expect(d.apiKey).toBe('')
    expect(d.model).toBe('')
    expect(d.extraArgs).toEqual({})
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

  it('takes steps, cfg and sampler defaults from the config it is given', () => {
    const p = resolveImageParams(
      { prompt: 'x' },
      cfg({ defaults: { steps: 8, cfgScale: 1, sampler: 'euler_a' } }),
      () => 1
    )
    expect([p.steps, p.cfgScale, p.sampler]).toEqual([8, 1, 'euler_a'])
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

  it('answers a clear error when disabled, and when no endpoint is set', () => {
    expect(() => resolveImageParams({ prompt: 'x' }, cfg({ enabled: false }))).toThrow(
      'image_generate: image generation is disabled (config imageGen.enabled)'
    )
    expect(() => resolveImageParams({ prompt: 'x' }, cfg({ endpoint: '  ' }))).toThrow(/imageGen\.endpoint/)
  })
})

describe('request building', () => {
  const p = { prompt: 'a fox', width: 512, height: 256, seed: 5, steps: 8, cfgScale: 1, sampler: 'euler' }

  it('the endpoint is a base URL; a trailing slash or /v1 is not doubled', () => {
    expect(imageEndpointUrl('http://h:1', 'generations')).toBe('http://h:1/v1/images/generations')
    expect(imageEndpointUrl('http://h:1/', 'edits')).toBe('http://h:1/v1/images/edits')
    expect(imageEndpointUrl('http://h:1/v1/', 'generations')).toBe('http://h:1/v1/images/generations')
  })

  it('extraArgs is the base; the job seed, sampler, steps and cfg go over it; other keys survive', () => {
    const c = cfg({
      extraArgs: { sample_params: { custom_sigmas: [1, 0.5, 0], guidance: { txt_cfg: 9, img_cfg: 2 } }, vae_tiling: 1 }
    })
    expect(buildExtraArgs(c, p)).toEqual({
      seed: 5,
      vae_tiling: 1,
      sample_params: {
        custom_sigmas: [1, 0.5, 0],
        sample_method: 'euler',
        sample_steps: 8,
        guidance: { txt_cfg: 1, img_cfg: 2 }
      }
    })
    expect(buildRequestPrompt(c, p)).toMatch(/^a fox <sd_cpp_extra_args>\{.*\}<\/sd_cpp_extra_args>$/)
    expect(deepMerge({ a: { b: 1, c: [1] } }, { a: { c: [2] } })).toEqual({ a: { b: 1, c: [2] } })
  })
})

describe('messages', () => {
  it('done and failed texts', () => {
    const p = { prompt: 'x', width: 512, height: 512, seed: 42, steps: 8, cfgScale: 6, sampler: 'euler' }
    expect(formatImageDone('img-1', '/data/images/2026-12-20/img-1.png', p, 181)).toBe(
      '[Image done: img-1] /data/images/2026-12-20/img-1.png (512x512, 181 s, seed 42)'
    )
    expect(formatImageFailed('img-2', 'HTTP 500 from http://h: boom')).toBe(
      '[Image failed: img-2] HTTP 500 from http://h: boom'
    )
  })
})

describe('image queue', () => {
  function setup(get: () => ImageGenConfig = () => cfg()) {
    const sent: Array<[string, string]> = []
    let n = 0
    const queue = createImageQueue({
      config: get,
      dataDir: path.join(dir, 'data'),
      notify: (thread, text) => {
        sent.push([thread, text])
      },
      newId: () => `img-${++n}`
    })
    /** Waits until `n` end messages arrived: the queue's only output. */
    const delivered = (n: number) => vi.waitFor(() => expect(sent).toHaveLength(n), { timeout: 15_000, interval: 20 })
    return { queue, sent, delivered }
  }

  it('text-to-image: one JSON POST to /v1/images/generations, writes <id>.png and <id>.json, tells the thread', async () => {
    const { queue, sent, delivered } = setup(() =>
      cfg({
        apiKey: 'secret-key',
        model: 'sd-local',
        defaults: { steps: 8, cfgScale: 1, sampler: 'euler' },
        extraArgs: { sample_params: { custom_sigmas: [1, 0.5, 0] } }
      })
    )
    const r = queue.submit({ threadKey: 'thread-a', prompt: 'a fox', seed: 9, width: 640, height: 384 })
    expect(r).toMatchObject({ jobId: 'img-1', queuePosition: 0, width: 640, height: 384, seed: 9, steps: 8 })
    const day = new Date().toISOString().slice(0, 10)
    expect(r.outputPath).toBe(path.join(dir, 'out', day, 'img-1.png'))
    await delivered(1)
    expect(sent[0][0]).toBe('thread-a')
    expect(sent[0][1]).toMatch(/^\[Image done: img-1\] .*img-1\.png \(640x384, \d+ s, seed 9\)$/)
    expect(fs.readFileSync(r.outputPath)).toEqual(RESULT)
    const side = JSON.parse(fs.readFileSync(r.outputPath.replace('.png', '.json'), 'utf8'))
    expect(side).toMatchObject({
      id: 'img-1',
      status: 'done',
      thread: 'thread-a',
      model: 'sd-local',
      params: { prompt: 'a fox', seed: 9, steps: 8 }
    })

    expect(seen).toHaveLength(1)
    const req = seen[0]
    expect([req.method, req.url]).toEqual(['POST', '/v1/images/generations'])
    expect(req.headers.authorization).toBe('Bearer secret-key')
    expect(req.headers['content-type']).toBe('application/json')
    const body = JSON.parse(req.body.toString())
    expect(body).toMatchObject({ model: 'sd-local', size: '640x384', n: 1, output_format: 'png' })
    expect(body.prompt.startsWith('a fox <sd_cpp_extra_args>')).toBe(true)
    expect(JSON.parse(/<sd_cpp_extra_args>(.*)<\/sd_cpp_extra_args>/.exec(body.prompt)![1])).toEqual({
      seed: 9,
      sample_params: {
        custom_sigmas: [1, 0.5, 0],
        sample_method: 'euler',
        sample_steps: 8,
        guidance: { txt_cfg: 1 }
      }
    })
  })

  it('an edit: multipart POST to /v1/images/edits with the reference as image[]; no auth header without apiKey', async () => {
    const { queue, delivered, sent } = setup()
    const ref = reference(1824, 1024)
    queue.submit({ threadKey: 't', prompt: 'make it night', reference: ref, seed: 4 })
    await delivered(1)
    expect(sent[0][1]).toMatch(/^\[Image done: img-1\] .*\(1376x768, \d+ s, seed 4\)$/)
    const req = seen[0]
    expect([req.method, req.url]).toEqual(['POST', '/v1/images/edits'])
    expect(req.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/)
    expect(req.headers.authorization).toBeUndefined()
    const text = req.body.toString('latin1')
    expect(text).toContain('name="prompt"')
    expect(text).toContain('make it night <sd_cpp_extra_args>')
    expect(text).toContain('name="size"\r\n\r\n1376x768')
    expect(text).toMatch(/name="image\[\]"; filename="ref\.png"\r\nContent-Type: image\/png/)
    expect(req.body.includes(pngHeader(1824, 1024))).toBe(true)
    expect(extraArgsOf(req).seed).toBe(4)
  })

  it('with no outputDir it writes under <dataDir>/images/<date>', async () => {
    const { queue, delivered } = setup(() => cfg({ outputDir: '' }))
    const r = queue.submit({ threadKey: 't', prompt: 'x' })
    expect(r.outputPath.startsWith(path.join(dir, 'data', 'images') + path.sep)).toBe(true)
    await delivered(1)
    expect(fs.existsSync(r.outputPath)).toBe(true)
  })

  it('runs one job at a time, in submit order, and reports the queue position', async () => {
    let active = 0
    let maxActive = 0
    const order: string[] = []
    respond = (req, res) => {
      active++
      maxActive = Math.max(maxActive, active)
      order.push(/(one|two|three)/.exec(req.body.toString())![1])
      setTimeout(() => {
        active--
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ b64_json: RESULT.toString('base64') }] }))
      }, 80)
    }
    const { queue, sent, delivered } = setup()
    const a = queue.submit({ threadKey: 't1', prompt: 'one' })
    const b = queue.submit({ threadKey: 't2', prompt: 'two' })
    const c = queue.submit({ threadKey: 't1', prompt: 'three' })
    expect([a.queuePosition, b.queuePosition, c.queuePosition]).toEqual([0, 1, 2])
    await delivered(3)
    expect(maxActive).toBe(1)
    expect(order).toEqual(['one', 'two', 'three'])
    expect(sent.map(([t, s]) => `${t} ${s.slice(0, 19)}`)).toEqual([
      't1 [Image done: img-1]',
      't2 [Image done: img-2]',
      't1 [Image done: img-3]'
    ])
  })

  it('an HTTP 500 reports the status and the server error text, and does not block the next job', async () => {
    const { queue, sent, delivered } = setup()
    const bad = queue.submit({ threadKey: 't', prompt: 'boom [500]' })
    queue.submit({ threadKey: 't', prompt: 'fine' })
    await delivered(2)
    expect(sent[0][1]).toMatch(
      /^\[Image failed: img-1\] HTTP 500 .*from http:\/\/127\.0\.0\.1:\d+: out of memory in the sampler$/
    )
    expect(sent[1][1]).toMatch(/^\[Image done: img-2\]/)
    expect(fs.existsSync(bad.outputPath)).toBe(false)
    expect(JSON.parse(fs.readFileSync(bad.outputPath.replace('.png', '.json'), 'utf8'))).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('out of memory in the sampler')
    })
  })

  it('a plain-text error body is quoted too; an answer without an image is a failure', async () => {
    respond = (_req, res) => {
      res.writeHead(503, 'Busy')
      res.end('model is loading')
    }
    const { queue, sent, delivered } = setup()
    queue.submit({ threadKey: 't', prompt: 'x' })
    await delivered(1)
    expect(sent[0][1]).toMatch(
      /^\[Image failed: img-1\] HTTP 503 Busy from http:\/\/127\.0\.0\.1:\d+: model is loading$/
    )
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
    }
    queue.submit({ threadKey: 't', prompt: 'y' })
    await delivered(2)
    expect(sent[1][1]).toMatch(/^\[Image failed: img-2\] .* answered HTTP 200 without an image/)
  })

  it('a refused connection is a failure that names the endpoint, not a crash', async () => {
    const probe = net.createServer()
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
    const dead = `http://127.0.0.1:${(probe.address() as net.AddressInfo).port}`
    await new Promise((r) => probe.close(r))
    const { queue, sent, delivered } = setup(() => cfg({ endpoint: dead }))
    queue.submit({ threadKey: 't', prompt: 'x' })
    await delivered(1)
    expect(sent[0][1]).toBe(`[Image failed: img-1] could not reach ${dead}: ECONNREFUSED`)
  })

  it('aborts a request past timeoutMs and moves on to the next job', async () => {
    const { queue, sent, delivered } = setup(() => cfg({ timeoutMs: 300 }))
    const t0 = Date.now()
    queue.submit({ threadKey: 't', prompt: 'forever [slow]' })
    queue.submit({ threadKey: 't', prompt: 'after' })
    await delivered(2)
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(sent[0][1]).toMatch(/^\[Image failed: img-1\] timed out after 0.3 s waiting for http:\/\/127\.0\.0\.1:\d+$/)
    expect(sent[1][1]).toMatch(/^\[Image done: img-2\]/)
  })

  it('rejects an invalid call at once and queues nothing', () => {
    const { queue } = setup()
    expect(() => queue.submit({ threadKey: 't', prompt: 'x', width: 100, height: 100 })).toThrow(/multiple of 32/)
    // Nothing was queued: the next job starts at once.
    expect(queue.submit({ threadKey: 't', prompt: 'x' }).queuePosition).toBe(0)
  })

  it('disabled: the call throws the clear error and nothing is sent', () => {
    const { queue } = setup(() => cfg({ enabled: false }))
    expect(() => queue.submit({ threadKey: 't', prompt: 'x' })).toThrow(
      'image_generate: image generation is disabled (config imageGen.enabled)'
    )
    expect(seen).toHaveLength(0)
  })

  it('reads config at use: a change between two calls applies to the second with no new queue', async () => {
    let live = cfg({ enabled: false })
    const { queue, delivered } = setup(() => live)
    expect(() => queue.submit({ threadKey: 't', prompt: 'x' })).toThrow(/disabled/)
    live = cfg({ model: 'first', apiKey: 'k1' })
    queue.submit({ threadKey: 't', prompt: 'a' })
    await delivered(1)
    live = cfg({ model: 'second', apiKey: 'k2', defaults: { steps: 4, cfgScale: 2, sampler: 'euler_a' } })
    queue.submit({ threadKey: 't', prompt: 'b' })
    await delivered(2)
    expect(JSON.parse(seen[0].body.toString()).model).toBe('first')
    expect(seen[0].headers.authorization).toBe('Bearer k1')
    expect(JSON.parse(seen[1].body.toString()).model).toBe('second')
    expect(seen[1].headers.authorization).toBe('Bearer k2')
    expect(extraArgsOf(seen[1]).sample_params).toMatchObject({ sample_steps: 4, sample_method: 'euler_a' })
  })

  it('a queued job takes the endpoint and the enabled flag as they are when it starts', async () => {
    let live = cfg()
    respond = (req, res) => {
      const wait = req.body.toString().includes('first') ? 150 : 0
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ b64_json: RESULT.toString('base64') }] }))
      }, wait)
    }
    const { queue, sent, delivered } = setup(() => live)
    queue.submit({ threadKey: 't', prompt: 'first' })
    queue.submit({ threadKey: 't', prompt: 'second' })
    live = cfg({ enabled: false }) // switched off while the second waits
    await delivered(2)
    expect(sent[0][1]).toMatch(/^\[Image done: img-1\]/)
    expect(sent[1][1]).toBe(
      '[Image failed: img-2] image_generate: image generation is disabled (config imageGen.enabled)'
    )
    expect(seen).toHaveLength(1)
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
    await vi.waitFor(() => expect(calls).toBe(2), { timeout: 15_000, interval: 20 })
  })
})
