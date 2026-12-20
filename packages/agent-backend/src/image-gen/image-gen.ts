// Local image generation for the `image_generate` MCP tool: stable-diffusion.cpp's
// `sd-cli`, one job at a time, in its own process behind a configurable wrapper
// (config `imageGen`). The queue lives in memory: a restart loses queued jobs.
//
// A job takes minutes, so the tool returns at once with a job id. When the job
// ends, one message goes into the calling thread (`notify`):
//
//   [Image done: <job id>] <absolute path> (<w>x<h>, <n> s, seed <n>)
//   [Image failed: <job id>] <reason>

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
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
/** Longest stderr tail kept for a failure message, in characters. */
const STDERR_TAIL = 1500
/** Time between SIGTERM and SIGKILL when a job times out. */
const KILL_GRACE_MS = 5000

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

export interface ImageCommand {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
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
export function checkImageGenConfig(cfg: ImageGenConfig, withReference: boolean): void {
  if (!cfg.enabled) throw new Error('image_generate: image generation is disabled (config imageGen.enabled)')
  const missing = [
    ['binary', cfg.binary],
    ['models.diffusion', cfg.models.diffusion],
    ['models.textEncoder', cfg.models.textEncoder],
    ['models.vae', cfg.models.vae],
    ...(withReference ? [['models.visionEncoder', cfg.models.visionEncoder]] : [])
  ]
    .filter(([, v]) => !v)
    .map(([k]) => `imageGen.${k}`)
  if (missing.length) throw new Error(`image_generate: config not set: ${missing.join(', ')}`)
}

/** Validate a request against the config and fill in the defaults. Throws a message the agent can act on. */
export function resolveImageParams(
  req: Omit<ImageRequest, 'threadKey'>,
  cfg: ImageGenConfig,
  randomSeed: () => number = () => randomInt(0, 2 ** 31)
): ImageParams {
  const prompt = req.prompt?.trim()
  if (!prompt) throw new Error('image_generate: prompt is required')
  checkImageGenConfig(cfg, !!req.reference)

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

/** The process to run: wrapper, then `sd-cli` with the flags. Text-to-image has no `-r` and no `--llm_vision`. */
export function buildImageCommand(
  cfg: ImageGenConfig,
  p: ImageParams,
  outputPath: string,
  baseEnv: NodeJS.ProcessEnv = process.env
): ImageCommand {
  const sd = [
    cfg.binary,
    '--diffusion-model',
    cfg.models.diffusion,
    '--vae',
    cfg.models.vae,
    '--llm',
    cfg.models.textEncoder,
    ...(p.reference ? ['--llm_vision', cfg.models.visionEncoder, '-r', p.reference] : []),
    '-p',
    p.prompt,
    '--cfg-scale',
    String(p.cfgScale),
    '--sampling-method',
    p.sampler,
    '--steps',
    String(p.steps),
    '-W',
    String(p.width),
    '-H',
    String(p.height),
    '--seed',
    String(p.seed),
    '-o',
    outputPath
  ]
  const [command, ...args] = [...cfg.wrapper, ...sd]
  return {
    command,
    args,
    env: { ...baseEnv, ...(cfg.libraryPath ? { LD_LIBRARY_PATH: cfg.libraryPath } : {}) }
  }
}

export function formatImageDone(id: string, file: string, p: ImageParams, seconds: number): string {
  return `[Image done: ${id}] ${file} (${p.width}x${p.height}, ${seconds} s, seed ${p.seed})`
}

export function formatImageFailed(id: string, reason: string, stderrTail?: string): string {
  const tail = stderrTail?.trim()
  return `[Image failed: ${id}] ${reason}${tail ? `\n\nstderr (tail):\n\n\`\`\`\n${tail}\n\`\`\`` : ''}`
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
  /** Read at each submit, so a config change applies to the next job. */
  config: () => ImageGenConfig
  /** Where results go when config `imageGen.outputDir` is empty: `<dataDir>/images`. */
  dataDir: string
  /** Deliver the end message into the thread that asked. */
  notify: (threadKey: string, text: string) => void | Promise<void>
  now?: () => number
  newId?: () => string
  spawn?: typeof nodeSpawn
}

/** What the `image_generate` MCP tool needs; the server binds it to a queue. */
export interface ImageGenToolDeps {
  /** Config `imageGen.enabled`; read as a thread's MCP server starts. */
  enabled(): boolean
  submit(req: ImageRequest): ImageSubmitResult
}

export const IMAGE_GENERATE_DESCRIPTION =
  "Generate a new image from a prompt, or edit an existing one (pass `reference`), on this machine's GPU with Qwen Image. " +
  'A job takes minutes (about 3 for 1024x1024, 6 for 1824x1024 at 20 steps), so the call returns at once with the job id, ' +
  'the output path and the queue position. When the job ends, one message arrives in this thread: ' +
  '"[Image done: <job id>] <path> (<w>x<h>, <s> s, seed <n>)" or "[Image failed: <job id>] <reason>" with the end of the error output. ' +
  'End your turn and wait for it; do not poll. The path is a PNG you can show to the user or read. ' +
  'Jobs run one at a time, in order, for every thread: others wait in a queue kept in memory, so a server restart loses queued and running jobs (no message arrives for them). ' +
  "Width and height are multiples of 32 (default 1024x1024; an edit takes the reference's aspect ratio at about 1 megapixel); " +
  'a size over the configured pixel cap is refused, and a job past the configured time limit (default 20 min) is killed. ' +
  'The prompt, settings, seed and timing are saved next to the image as <job id>.json. ' +
  'Describe the picture in plain concrete words; for an edit, say what to change and what to keep.'

interface Job {
  id: string
  threadKey: string
  params: ImageParams
  cfg: ImageGenConfig
  outputPath: string
  createdAt: number
}

export interface ImageQueue {
  submit(req: ImageRequest): ImageSubmitResult
}

export function createImageQueue(deps: ImageQueueDeps): ImageQueue {
  const now = deps.now ?? Date.now
  const newId = deps.newId ?? (() => `img-${randomUUID().slice(0, 8)}`)
  const spawn = deps.spawn ?? nodeSpawn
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
    waiting.push({ id, threadKey: req.threadKey, params, cfg, outputPath, createdAt: now() })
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
    let tail = ''
    try {
      fs.mkdirSync(path.dirname(job.outputPath), { recursive: true })
      const cmd = buildImageCommand(job.cfg, job.params, job.outputPath)
      const result = await runProcess(spawn, cmd, job.cfg.timeoutMs)
      tail = result.stderrTail
      if (result.error) reason = result.error
      else if (result.timedOut) reason = `timed out after ${Math.round(job.cfg.timeoutMs / 1000)} s and was killed`
      else if (result.code !== 0)
        reason = `sd-cli exited with ${result.signal ? `signal ${result.signal}` : `code ${result.code}`}`
      else if (!fs.existsSync(job.outputPath) || fs.statSync(job.outputPath).size === 0) {
        reason = 'sd-cli exited without writing the image'
      } else status = 'done'
    } catch (err) {
      reason = (err as Error).message
    }
    const seconds = Math.round((now() - started) / 1000)
    writeSidecar(job, status, seconds, status === 'failed' ? reason : undefined)
    await tell(
      job.threadKey,
      status === 'done'
        ? formatImageDone(job.id, job.outputPath, job.params, seconds)
        : formatImageFailed(job.id, reason, tail)
    )
  }

  /** `<job id>.json` next to the image: what it takes to make the same picture again. */
  function writeSidecar(job: Job, status: string, seconds: number, error?: string): void {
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
            models: job.cfg.models,
            command: [...job.cfg.wrapper, job.cfg.binary]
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

interface ProcessResult {
  code: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  stderrTail: string
  /** The process could not start. */
  error?: string
}

/** Run to the end, or kill its whole process group after `timeoutMs`. */
function runProcess(spawn: typeof nodeSpawn, cmd: ImageCommand, timeoutMs: number): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      // Its own process group: the timeout kills the wrapper and sd-cli together.
      child = spawn(cmd.command, cmd.args, { env: cmd.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    } catch (err) {
      resolve({
        code: null,
        signal: null,
        timedOut: false,
        stderrTail: '',
        error: `could not start: ${(err as Error).message}`
      })
      return
    }
    let err = ''
    let out = ''
    const keep = (s: string, add: Buffer) => (s + add.toString('utf8')).slice(-8192)
    child.stderr?.on('data', (d: Buffer) => (err = keep(err, d)))
    child.stdout?.on('data', (d: Buffer) => (out = keep(out, d)))

    let timedOut = false
    let killTimer: NodeJS.Timeout | undefined
    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig)
      } catch {
        try {
          child.kill(sig)
        } catch {
          /* already gone */
        }
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      signalGroup('SIGTERM')
      killTimer = setTimeout(() => signalGroup('SIGKILL'), KILL_GRACE_MS)
    }, timeoutMs)

    let settled = false
    const finish = (r: ProcessResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolve(r)
    }
    const tailOf = () => (err.trim() ? err : out).trim().slice(-STDERR_TAIL)
    child.on('error', (e) =>
      finish({ code: null, signal: null, timedOut, stderrTail: tailOf(), error: `could not start: ${e.message}` })
    )
    child.on('close', (code, signal) => finish({ code, signal, timedOut, stderrTail: tailOf() }))
  })
}
