// Timed input. A real hand does not wait for a slow page, so events go to
// Chromium on a clock and no send waits for the reply to the one before it.
// Playwright's own mouse calls wait, which hides lag. While the page is busy,
// Chromium merges moves, as it does for real input.

import type { CDPSession, Locator, Page } from 'playwright-core'
import type { InputModifier, InputResult, InputStep, InputTarget } from './types.js'

export interface Point {
  x: number
  y: number
}

const DEFAULT_HZ = 120
const MAX_HZ = 1000
/** Longest time the steps of one call may ask for. */
const MAX_DURATION_MS = 60_000
const MAX_STEPS = 100
const DEFAULT_PINCH_SPEED = 800
const TARGET_TIMEOUT_MS = 5000

const BUTTON_BITS = { left: 1, right: 2, middle: 4 } as const
const MODIFIER_BITS: Record<InputModifier, number> = { alt: 1, ctrl: 2, meta: 4, shift: 8 }

type MouseParams = Parameters<CDPSession['send']>[1] & {
  type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel'
  x: number
  y: number
  [key: string]: unknown
}

/** A step with its targets turned into points. */
export type PlannedStep =
  /** Mouse events at `at` ms after the start of the step. */
  | { type: 'stream'; events: Array<{ at: number; params: MouseParams }>; durationMs: number }
  | { type: 'pinch'; x: number; y: number; scale: number; source: 'trackpad' | 'touch'; speed: number }
  | { type: 'pause'; ms: number }
  | { type: 'mark'; name: string }

/** `count + 1` points along the polyline, equally spaced by length, from the first point to the last. */
export function interpolate(path: Point[], count: number): Point[] {
  const lengths = path.slice(1).map((p, i) => Math.hypot(p.x - path[i].x, p.y - path[i].y))
  const total = lengths.reduce((a, b) => a + b, 0)
  const round = (n: number) => Math.round(n * 100) / 100
  return Array.from({ length: count + 1 }, (_, i) => {
    if (total === 0) return { ...path[path.length - 1] }
    let left = (total * i) / count
    let segment = 0
    while (segment < lengths.length - 1 && left > lengths[segment]) left -= lengths[segment++]
    const from = path[segment]
    const to = path[segment + 1]
    const part = lengths[segment] === 0 ? 1 : Math.min(1, left / lengths[segment])
    return { x: round(from.x + (to.x - from.x) * part), y: round(from.y + (to.y - from.y) * part) }
  })
}

function number(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`browser: input \`${name}\` must be a number from ${min} to ${max}`)
  }
  return value
}

/** Events in a stream of `durationMs` at `hz`. */
const samples = (durationMs: number, hz: unknown): number =>
  Math.max(1, Math.round((durationMs * number(hz ?? DEFAULT_HZ, 'hz', 1, MAX_HZ)) / 1000))

/** Turn one step into what the sender does. `points` are the step's targets, in order. */
export function planStep(step: InputStep, points: Point[]): PlannedStep {
  switch (step.type) {
    case 'move':
    case 'drag': {
      if (points.length < 2) throw new Error(`browser: input ${step.type} needs a \`path\` of two or more points`)
      const durationMs = number(step.durationMs, 'durationMs', 0, MAX_DURATION_MS)
      const count = samples(durationMs, step.hz)
      const button = step.type === 'drag' ? (step.button ?? 'left') : undefined
      if (button && !(button in BUTTON_BITS)) throw new Error('browser: input `button` must be left, middle or right')
      const held = button ? { button, buttons: BUTTON_BITS[button] } : {}
      const events: Array<{ at: number; params: MouseParams }> = interpolate(points, count).map((point, i) => ({
        at: (durationMs * i) / count,
        // The first move of a drag only places the pointer.
        params: { type: 'mouseMoved', ...point, ...(i > 0 ? held : {}) }
      }))
      if (button) {
        const click = { button, clickCount: 1 }
        events.splice(1, 0, {
          at: 0,
          params: { type: 'mousePressed', ...points[0], ...click, buttons: BUTTON_BITS[button] }
        })
        events.push({
          at: durationMs,
          params: { type: 'mouseReleased', ...points[points.length - 1], ...click, buttons: 0 }
        })
      }
      return { type: 'stream', events, durationMs }
    }
    case 'wheel': {
      const durationMs = number(step.durationMs ?? 0, 'durationMs', 0, MAX_DURATION_MS)
      const count = samples(durationMs, step.hz)
      const deltaX = number(step.deltaX ?? 0, 'deltaX', -1e6, 1e6)
      const deltaY = number(step.deltaY ?? 0, 'deltaY', -1e6, 1e6)
      let modifiers = 0
      for (const name of step.modifiers ?? []) {
        if (!(name in MODIFIER_BITS)) throw new Error('browser: input `modifiers` are alt, ctrl, meta and shift')
        modifiers |= MODIFIER_BITS[name]
      }
      const params: MouseParams = {
        type: 'mouseWheel',
        ...points[0],
        deltaX: deltaX / count,
        deltaY: deltaY / count,
        modifiers
      }
      const events = Array.from({ length: count }, (_, i) => ({ at: (durationMs * (i + 1)) / count, params }))
      return { type: 'stream', events, durationMs }
    }
    case 'pinch': {
      const source = step.source ?? 'trackpad'
      if (source !== 'trackpad' && source !== 'touch') {
        throw new Error("browser: input pinch `source` must be 'trackpad' or 'touch'")
      }
      return {
        type: 'pinch',
        ...points[0],
        scale: number(step.scale, 'scale', 0.1, 10),
        source,
        speed: number(step.speed ?? DEFAULT_PINCH_SPEED, 'speed', 50, 10_000)
      }
    }
    case 'pause':
      return { type: 'pause', ms: number(step.ms, 'ms', 0, MAX_DURATION_MS) }
    case 'mark':
      if (typeof step.name !== 'string' || !step.name) throw new Error('browser: input mark needs `name`')
      return { type: 'mark', name: step.name }
    default:
      throw new Error('browser: input step `type` must be move, drag, wheel, pinch, pause or mark')
  }
}

function targetsOf(step: InputStep): InputTarget[] {
  if (step.type === 'move' || step.type === 'drag') {
    if (!Array.isArray(step.path)) throw new Error(`browser: input ${step.type} needs a \`path\``)
    return step.path
  }
  if (step.type === 'wheel' || step.type === 'pinch') return [step.at]
  return []
}

async function resolveTarget(
  page: Page,
  target: InputTarget,
  locate: (target: InputTarget) => Locator
): Promise<Point> {
  const t = (target ?? {}) as { x?: unknown; y?: unknown; ref?: unknown; selector?: unknown }
  if (typeof t.x === 'number' && typeof t.y === 'number') return { x: t.x, y: t.y }
  if (typeof t.ref !== 'string' && typeof t.selector !== 'string') {
    throw new Error('browser: an input target is {x, y}, {ref} or {selector}')
  }
  const name = String(t.selector ?? t.ref)
  const box = await locate(target).boundingBox({ timeout: TARGET_TIMEOUT_MS })
  if (!box) throw new Error(`browser: input target "${name}" is not visible`)
  const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
  const view = page.viewportSize()
  if (view && (point.x < 0 || point.y < 0 || point.x >= view.width || point.y >= view.height)) {
    throw new Error(`browser: the centre of input target "${name}" is outside the viewport; scroll to it first`)
  }
  return point
}

/** Check every step and find every point before the first event goes out. */
export async function planSteps(
  page: Page,
  steps: InputStep[],
  locate: (target: InputTarget) => Locator
): Promise<PlannedStep[]> {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_STEPS) {
    throw new Error(`browser: input needs 1 to ${MAX_STEPS} \`steps\``)
  }
  const planned: PlannedStep[] = []
  let total = 0
  for (const step of steps) {
    const points: Point[] = []
    for (const target of targetsOf(step)) points.push(await resolveTarget(page, target, locate))
    const plan = planStep(step, points)
    total += plan.type === 'stream' ? plan.durationMs : plan.type === 'pause' ? plan.ms : 0
    planned.push(plan)
  }
  if (total > MAX_DURATION_MS) {
    throw new Error(`browser: input steps take ${total} ms; the limit of one call is ${MAX_DURATION_MS} ms`)
  }
  return planned
}

/** Settle with `work`, or reject as soon as the signal aborts. */
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function sleepUntil(due: number, signal?: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // A timer can fire a little early.
    for (let left = due - performance.now(); left > 0; left = due - performance.now()) {
      await abortable(new Promise<void>((resolve) => (timer = setTimeout(resolve, left))), signal)
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Send the steps on a clock. A mark and a pinch are barriers: the events before
 * them are all handled first, so each mark starts its interaction at the right
 * place. A failed or cancelled drag still releases the button.
 */
export async function sendInput(
  cdp: CDPSession,
  steps: PlannedStep[],
  hooks: { mark: (name: string) => Promise<void>; signal?: AbortSignal }
): Promise<InputResult> {
  const { signal } = hooks
  let sent = 0
  let lateMs = 0
  let durationMs = 0
  let replies: Array<Promise<unknown>> = []
  let failure: { error: unknown } | undefined
  /** Start of the current segment, and the time planned so far inside it. */
  let base: number | undefined
  let offset = 0
  let pressed: MouseParams | undefined

  const start = () => (base ??= performance.now())

  const dispatch = (params: MouseParams) => {
    const reply = cdp.send('Input.dispatchMouseEvent', params as any)
    reply.catch((error) => (failure ??= { error }))
    replies.push(reply)
    sent++
    if (params.type === 'mousePressed') pressed = params
    if (params.type === 'mouseReleased') pressed = undefined
  }

  /** End the segment: take its time, then wait for every reply. */
  const barrier = async () => {
    if (base !== undefined) durationMs += performance.now() - base
    base = undefined
    offset = 0
    const waiting = replies
    replies = []
    await abortable(Promise.all(waiting), signal)
  }

  try {
    for (const step of steps) {
      signal?.throwIfAborted()
      if (step.type === 'stream') {
        const from = start() + offset
        for (const event of step.events) {
          const due = from + event.at
          await sleepUntil(due, signal)
          signal?.throwIfAborted()
          if (failure) throw failure.error
          lateMs = Math.max(lateMs, performance.now() - due)
          dispatch(event.params)
        }
        offset += step.durationMs
      } else if (step.type === 'pause') {
        const from = start()
        offset += step.ms
        await sleepUntil(from + offset, signal)
      } else if (step.type === 'mark') {
        await barrier()
        await abortable(hooks.mark(step.name), signal)
      } else {
        await barrier()
        start()
        sent++
        await abortable(
          cdp.send('Input.synthesizePinchGesture', {
            x: step.x,
            y: step.y,
            scaleFactor: step.scale,
            relativeSpeed: step.speed,
            gestureSourceType: step.source === 'trackpad' ? 'mouse' : 'touch'
          }),
          signal
        )
        await barrier()
      }
    }
    await barrier()
  } finally {
    // No wait: the page can be the reason for the failure.
    if (pressed) {
      const release = { ...pressed, type: 'mouseReleased', buttons: 0 }
      void cdp.send('Input.dispatchMouseEvent', release as any).catch(() => {})
    }
  }
  const tenth = (n: number) => Math.round(n * 10) / 10
  return { sent, durationMs: tenth(durationMs), lateMs: tenth(lateMs) }
}
