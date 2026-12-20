// Image generation for the `image_generate` MCP tool: one HTTP request per job to an
// OpenAI-style images endpoint (config `imageGen.endpoint`), one job at a time.
// The server must be stable-diffusion.cpp's `sd-server`, or accept its extension of that API: seed, steps,
// sampler and CFG scale travel in a `<sd_cpp_extra_args>` block at the end of the prompt. Every setting is read from
// config at the moment it is used, so a config change applies to the next job. The queue
// lives in memory: a restart loses queued jobs.
//
// A job takes a while, so the tool returns at once with a job id. When the job ends,
// one message goes into the calling thread (`notify`):
//
//   [Image done: <job id>] <absolute path> (<w>x<h>, <n> s, seed <n>)
//   [Image failed: <job id>] <reason>

import { randomInt, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SovereignConfig } from '@sovereign/config'
import { readImageSize, type ImageSize } from './image-size.js'

export type ImageGenConfig = SovereignConfig['imageGen']

/** Pixel sizes are multiples of this: the model's latent grid. */
export const SIZE_STEP = 32
/** Text-to-image size without a width and height. */
export const DEFAULT_SIZE = 1024
/** An edit without a size gets the reference's aspect ratio at about this many pixels. */
export const EDIT_TARGET_PIXELS = 1024 * 1024
/** Longest server error text kept for a failure message, in characters. */
const ERROR_TEXT_MAX = 1500

export interface ImageRequest {
  threadKey: string
  prompt: string
  /** Absolute path of an image to edit. */
  reference?: string
  width?: number
  height?: number
  seed?: number
  steps?: number
  cfgScale?: number
}

/** A request with every default filled in and every check passed. */
export interface ImageParams {
  prompt: string
  reference?: string
  width: number
  height: number
  seed: number
  steps: number
  cfgScale: number
  sampler: string
}

const roundTo = (n: number, step: number) => Math.max(step, Math.round(n / step) * step)

/** Width and height of an edit: the reference's aspect ratio at about one megapixel, multiples of 32, within `maxPixels`. */
export function deriveEditSize(ref: { width: number; height: number }, maxPixels: number): [number, number] {
  const target = Math.min(EDIT_TARGET_PIXELS, maxPixels)
  const scale = Math.sqrt(target / (ref.width * ref.height))
  let w = roundTo(ref.width * scale, SIZE_STEP)
  let h = roundTo(ref.height * scale, SIZE_STEP)
  // Rounding up can pass the cap: round down instead.
  if (w * h > maxPixels) {
    w = Math.max(SIZE_STEP, Math.floor((ref.width * scale) / SIZE_STEP) * SIZE_STEP)
    h = Math.max(SIZE_STEP, Math.floor((ref.height * scale) / SIZE_STEP) * SIZE_STEP)
  }
  return [w, h]
}

function checkSide(name: string, v: number): void {
  if (!Number.isInteger(v) || v < SIZE_STEP || v % SIZE_STEP !== 0) {
    throw new Error(
      `image_generate: ${name} must be a whole multiple of ${SIZE_STEP}, at least ${SIZE_STEP} (got ${v})`
    )
  }
}

/** The config a job needs, or why it cannot run. */
export function checkImageGenConfig(cfg: ImageGenConfig): void {
  if (!cfg.enabled) throw new Error('image_generate: image generation is disabled (config imageGen.enabled)')
  if (!cfg.endpoint.trim()) throw new Error('image_generate: config not set: imageGen.endpoint')
}

/** Validate a request against the config and fill in the defaults. Throws a message the agent can act on. */
export function resolveImageParams(
  req: Omit<ImageRequest, 'threadKey'>,
  cfg: ImageGenConfig,
  randomSeed: () => number = () => randomInt(0, 2 ** 31)
): ImageParams {
  checkImageGenConfig(cfg)
  const prompt = req.prompt?.trim()
  if (!prompt) throw new Error('image_generate: prompt is required')

  let ref: ImageSize | undefined
  if (req.reference !== undefined) {
    if (!path.isAbsolute(req.reference)) throw new Error('image_generate: reference must be an absolute path')
    let stat: fs.Stats
    try {
      stat = fs.statSync(req.reference)
      fs.accessSync(req.reference, fs.constants.R_OK)
    } catch {
      throw new Error(`image_generate: reference ${req.reference} does not exist or is not readable`)
    }
    if (!stat.isFile()) throw new Error(`image_generate: reference ${req.reference} is not a file`)
    const size = readImageSize(req.reference)
    if (!size) throw new Error(`image_generate: reference ${req.reference} is not a PNG, JPEG or WebP image`)
    ref = size
  }

  let width = req.width
  let height = req.height
  if (width !== undefined) checkSide('width', width)
  if (height !== undefined) checkSide('height', height)
  if (width === undefined || height === undefined) {
    if (ref) {
      const [dw, dh] = deriveEditSize(ref, cfg.maxPixels)
      if (width === undefined && height === undefined) [width, height] = [dw, dh]
      // One side given: keep the reference's aspect ratio for the other.
      else if (width === undefined) width = roundTo((height! * ref.width) / ref.height, SIZE_STEP)
      else height = roundTo((width * ref.height) / ref.width, SIZE_STEP)
    } else {
      width ??= DEFAULT_SIZE
      height ??= DEFAULT_SIZE
    }
  }
  if (width! * height! > cfg.maxPixels) {
    throw new Error(
      `image_generate: ${width}x${height} is ${width! * height!} pixels; the most allowed is ${cfg.maxPixels}`
    )
  }

  const steps = req.steps ?? cfg.defaults.steps
  if (!Number.isInteger(steps) || steps < 1 || steps > 200) {
    throw new Error(`image_generate: steps must be a whole number from 1 to 200 (got ${steps})`)
  }
  const cfgScale = req.cfgScale ?? cfg.defaults.cfgScale
  if (!Number.isFinite(cfgScale) || cfgScale < 0 || cfgScale > 50) {
    throw new Error(`image_generate: cfgScale must be from 0 to 50 (got ${cfgScale})`)
  }
  const seed = req.seed ?? randomSeed()
  if (!Number.isInteger(seed) || seed < 0) throw new Error(`image_generate: seed must be a whole number, 0 or more`)

  return {
    prompt,
    ...(req.reference ? { reference: req.reference } : {}),
    width: width!,
    height: height!,
    seed,
    steps,
    cfgScale,
    sampler: cfg.defaults.sampler
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** `over` merged into a copy of `base`, objects key by key; arrays and scalars replace. */
export function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(over)) {
    out[k] = isObject(v) && isObject(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : v
  }
  return out
}

/**
 * The native stable-diffusion.cpp controls of one job: config `imageGen.extraArgs` as the base, then the job's
 * seed, sampler, steps and cfg scale over it. sd-server removes the block from the prompt before generation.
 */
export function buildExtraArgs(cfg: ImageGenConfig, p: ImageParams): Record<string, unknown> {
  return deepMerge(cfg.extraArgs, {
    seed: p.seed,
    sample_params: { sample_method: p.sampler, sample_steps: p.steps, guidance: { txt_cfg: p.cfgScale } }
  })
}

/** The prompt as sent: the text, then the `<sd_cpp_extra_args>` block (stable-diffusion.cpp's extension of the OpenAI API). */
export function buildRequestPrompt(cfg: ImageGenConfig, p: ImageParams): string {
  return `${p.prompt} <sd_cpp_extra_args>${JSON.stringify(buildExtraArgs(cfg, p))}</sd_cpp_extra_args>`
}

/** `<endpoint>/v1/<route>`; an endpoint that already ends in `/v1` keeps it. */
export function imageEndpointUrl(endpoint: string, route: 'generations' | 'edits'): string {
  const base = endpoint.trim().replace(/\/+$/, '')
  return `${base}${base.endsWith('/v1') ? '' : '/v1'}/images/${route}`
}

/** What went wrong in an HTTP response: the server's own error text when it sent one. */
function errorText(body: string): string {
  const text = body.trim()
  try {
    const j = JSON.parse(text) as { error?: unknown; message?: unknown }
    const e = j.error
    const msg = isObject(e) ? e.message : (e ?? j.message)
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, ERROR_TEXT_MAX)
  } catch {
    /* not JSON: use the text */
  }
  return text.slice(0, ERROR_TEXT_MAX)
}

/** Send one job to the endpoint and return the image bytes. Throws a message that names the HTTP status and the server's error text. */
export async function requestImage(
  cfg: ImageGenConfig,
  p: ImageParams,
  fetchImpl: typeof fetch = fetch
): Promise<Buffer> {
  const url = imageEndpointUrl(cfg.endpoint, p.reference ? 'edits' : 'generations')
  const prompt = buildRequestPrompt(cfg, p)
  const size = `${p.width}x${p.height}`
  const headers: Record<string, string> = cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}
  let init: RequestInit
  if (p.reference) {
    const form = new FormData()
    form.set('prompt', prompt)
    form.set('size', size)
    form.set('n', '1')
    form.set('output_format', 'png')
    if (cfg.model) form.set('model', cfg.model)
    const bytes = fs.readFileSync(p.reference)
    const type = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }[
      readImageSize(p.reference)?.format ?? 'png'
    ]
    form.append('image[]', new Blob([new Uint8Array(bytes)], { type }), path.basename(p.reference))
    init = { method: 'POST', headers, body: form }
  } else {
    init = {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(cfg.model ? { model: cfg.model } : {}),
        prompt,
        size,
        n: 1,
        output_format: 'png'
      })
    }
  }

  const signal = AbortSignal.timeout(cfg.timeoutMs)
  const origin = (() => {
    try {
      return new URL(url).origin
    } catch {
      return url
    }
  })()
  let res: Response
  try {
    res = await fetchImpl(url, { ...init, signal })
  } catch (err) {
    if (signal.aborted) throw new Error(`timed out after ${+(cfg.timeoutMs / 1000).toFixed(1)} s waiting for ${origin}`)
    const cause = (err as { cause?: { code?: string; message?: string } }).cause
    throw new Error(`could not reach ${origin}: ${cause?.code ?? cause?.message ?? (err as Error).message}`)
  }
  let body: Buffer
  try {
    body = Buffer.from(await res.arrayBuffer())
  } catch (err) {
    if (signal.aborted) throw new Error(`timed out after ${+(cfg.timeoutMs / 1000).toFixed(1)} s waiting for ${origin}`)
    throw new Error(`could not read the response from ${origin}: ${(err as Error).message}`)
  }
  if (!res.ok) {
    const text = errorText(body.toString('utf8'))
    throw new Error(
      `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''} from ${origin}${text ? `: ${text}` : ''}`
    )
  }
  let json: { data?: Array<{ b64_json?: string; url?: string }> }
  try {
    json = JSON.parse(body.toString('utf8'))
  } catch {
    throw new Error(`${origin} answered HTTP ${res.status} with a body that is not JSON`)
  }
  const item = json.data?.[0]
  if (item?.b64_json) {
    const img = Buffer.from(item.b64_json, 'base64')
    if (img.length) return img
  }
  if (item?.url) {
    let imgRes: Response
    try {
      imgRes = await fetchImpl(item.url, { headers, signal })
    } catch (err) {
      throw new Error(`could not download the image from ${item.url}: ${(err as Error).message}`)
    }
    if (!imgRes.ok) throw new Error(`HTTP ${imgRes.status} downloading the image from ${item.url}`)
    return Buffer.from(await imgRes.arrayBuffer())
  }
  throw new Error(`${origin} answered HTTP ${res.status} without an image (data[0].b64_json or data[0].url)`)
}

export function formatImageDone(id: string, file: string, p: ImageParams, seconds: number): string {
  return `[Image done: ${id}] ${file} (${p.width}x${p.height}, ${seconds} s, seed ${p.seed})`
}

export function formatImageFailed(id: string, reason: string): string {
  return `[Image failed: ${id}] ${reason}`
}

export interface ImageSubmitResult {
  jobId: string
  outputPath: string
  /** Jobs ahead of this one (the running one counts): 0 means it starts now. */
  queuePosition: number
  width: number
  height: number
  seed: number
  steps: number
}

export interface ImageQueueDeps {
  /** Read at each submit and again when a job starts, so a config change applies to the next job. */
  config: () => ImageGenConfig
  /** Where results go when config `imageGen.outputDir` is empty: `<dataDir>/images`. */
  dataDir: string
  /** Deliver the end message into the thread that asked. */
  notify: (threadKey: string, text: string) => void | Promise<void>
  now?: () => number
  newId?: () => string
  fetch?: typeof fetch
}

/** What the `image_generate` MCP tool needs; the server binds it to a queue. */
export interface ImageGenToolDeps {
  /** Validates against the config as it is now, queues, and throws a message the agent can act on (disabled, endpoint unset, bad input). */
  submit(req: ImageRequest): ImageSubmitResult
}

export const IMAGE_GENERATE_DESCRIPTION =
  'Generate a new image from a prompt, or edit an existing one (pass `reference`), on the image server the user configured. ' +
  'A job takes from tens of seconds to minutes, so the call returns at once with the job id, ' +
  'the output path and the queue position. When the job ends, one message arrives in this thread: ' +
  '"[Image done: <job id>] <path> (<w>x<h>, <s> s, seed <n>)" or "[Image failed: <job id>] <reason>". ' +
  'End your turn and wait for it; do not poll. The path is a PNG you can show to the user or read. ' +
  'Jobs run one at a time, in order, for every thread: others wait in a queue kept in memory, so a server restart loses queued and running jobs (no message arrives for them). ' +
  "Width and height are multiples of 32 (default 1024x1024; an edit takes the reference's aspect ratio at about 1 megapixel); " +
  'a size over the configured pixel cap is refused, and a job past the configured time limit fails. ' +
  'If image generation is switched off in the config the call answers with an error saying so. ' +
  'The prompt, settings, seed and timing are saved next to the image as <job id>.json. ' +
  'Describe the picture in plain concrete words; for an edit, say what to change and what to keep. ' +
  'Look at the image before you use it: a server can return a broken render (noise, or flat wrong colours) as done; if so, run the job again with another seed.'

interface Job {
  id: string
  threadKey: string
  params: ImageParams
  outputPath: string
  createdAt: number
}

export function createImageQueue(deps: ImageQueueDeps): ImageGenToolDeps {
  const now = deps.now ?? Date.now
  const newId = deps.newId ?? (() => `img-${randomUUID().slice(0, 8)}`)
  const waiting: Job[] = []
  let running: Job | undefined

  const tell = async (threadKey: string, text: string) => {
    try {
      await deps.notify(threadKey, text)
    } catch (err) {
      console.warn(`[image-gen] could not deliver a result to ${threadKey}:`, (err as Error)?.message)
    }
  }

  function submit(req: ImageRequest): ImageSubmitResult {
    const cfg = deps.config()
    const params = resolveImageParams(req, cfg)
    const id = newId()
    const day = new Date(now()).toISOString().slice(0, 10)
    const root = cfg.outputDir || path.join(deps.dataDir, 'images')
    const outputPath = path.resolve(root, day, `${id}.png`)
    const queuePosition = waiting.length + (running ? 1 : 0)
    waiting.push({ id, threadKey: req.threadKey, params, outputPath, createdAt: now() })
    void pump()
    return {
      jobId: id,
      outputPath,
      queuePosition,
      width: params.width,
      height: params.height,
      seed: params.seed,
      steps: params.steps
    }
  }

  async function pump(): Promise<void> {
    if (running) return
    const job = waiting.shift()
    if (!job) return
    running = job
    try {
      await runJob(job)
    } catch (err) {
      // runJob reports its own failures; this is a bug guard so the queue never stalls.
      console.warn('[image-gen] job runner crashed:', err)
    }
    running = undefined
    void pump()
  }

  async function runJob(job: Job): Promise<void> {
    const started = now()
    let status: 'done' | 'failed' = 'failed'
    let reason = ''
    let model = ''
    try {
      // Read now, not at submit: a job that waited in the queue runs with the config of the moment it starts.
      const cfg = deps.config()
      model = cfg.model
      checkImageGenConfig(cfg)
      const image = await requestImage(cfg, job.params, deps.fetch)
      fs.mkdirSync(path.dirname(job.outputPath), { recursive: true })
      fs.writeFileSync(job.outputPath, image)
      status = 'done'
    } catch (err) {
      reason = (err as Error).message
    }
    const seconds = Math.round((now() - started) / 1000)
    writeSidecar(job, status, seconds, model, status === 'failed' ? reason : undefined)
    await tell(
      job.threadKey,
      status === 'done'
        ? formatImageDone(job.id, job.outputPath, job.params, seconds)
        : formatImageFailed(job.id, reason)
    )
  }

  /** `<job id>.json` next to the image: what it takes to make the same picture again. */
  function writeSidecar(job: Job, status: string, seconds: number, model: string, error?: string): void {
    try {
      const file = job.outputPath.replace(/\.png$/, '.json')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(
        file,
        JSON.stringify(
          {
            id: job.id,
            status,
            ...(error ? { error } : {}),
            thread: job.threadKey,
            createdAt: new Date(job.createdAt).toISOString(),
            seconds,
            output: job.outputPath,
            params: job.params,
            model
          },
          null,
          2
        )
      )
    } catch (err) {
      console.warn(`[image-gen] could not write ${job.id}.json:`, (err as Error)?.message)
    }
  }

  return { submit }
}
