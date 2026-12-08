/**
 * The spike's frame: test pattern plus the ⬡ glyph, a pure function of
 * (frame id, tone). Only the strip (send time) and the label line depend on
 * anything else, and both sit above MASK_HEIGHT, which comparisons ignore.
 * So a receiver regenerates the exact source frame from the id it decodes.
 */

import { createCanvas, type Canvas, type SKRSContext2D } from '@napi-rs/canvas'
import { FPS, loudnessForFrame } from './audio.ts'
import { drawStrip, FRAME_HEIGHT, FRAME_WIDTH, MASK_HEIGHT } from './frame-id.ts'

type Planes = { width: number; height: number; data: Uint8ClampedArray | Uint8Array }

// BT.601 limited-range conversions in plain JS. These must not come from `@roamhq/wrtc`: this module
// runs in worker threads, and loading the wrtc addon a second time in a worker clobbers its
// process-wide constructor references, so the next remote track (`ontrack` -> `new MediaStream`)
// throws inside native code and aborts the process.
export function rgbaToI420(input: Planes, output: Planes): void {
  const { width, height } = input
  const src = input.data
  const out = output.data
  const uOff = width * height
  const vOff = uOff + (width >> 1) * (height >> 1)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      out[y * width + x] = ((66 * src[i] + 129 * src[i + 1] + 25 * src[i + 2] + 128) >> 8) + 16
    }
  }
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      let r = 0,
        g = 0,
        b = 0
      for (const [dy, dx] of [
        [0, 0],
        [0, 1],
        [1, 0],
        [1, 1]
      ]) {
        const i = ((y + dy) * width + x + dx) * 4
        r += src[i]
        g += src[i + 1]
        b += src[i + 2]
      }
      r >>= 2
      g >>= 2
      b >>= 2
      const c = (y >> 1) * (width >> 1) + (x >> 1)
      out[uOff + c] = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128
      out[vOff + c] = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128
    }
  }
}

function i420ToRgba(input: Planes, output: Planes): void {
  const { width, height } = input
  const src = input.data
  const out = output.data
  const uOff = width * height
  const vOff = uOff + (width >> 1) * (height >> 1)
  const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = 298 * (src[y * width + x] - 16)
      const ci = (y >> 1) * (width >> 1) + (x >> 1)
      const d = src[uOff + ci] - 128
      const e = src[vOff + ci] - 128
      const i = (y * width + x) * 4
      out[i] = clamp((c + 409 * e + 128) >> 8)
      out[i + 1] = clamp((c - 100 * d - 208 * e + 128) >> 8)
      out[i + 2] = clamp((c + 516 * d + 128) >> 8)
      out[i + 3] = 255
    }
  }
}

const BARS = ['#ffffff', '#e6e61a', '#1ae6e6', '#1ae61a', '#e61ae6', '#e61a1a', '#1a1ae6', '#101010']
const BACKGROUND = '#101418'

export class Scene {
  readonly canvas: Canvas = createCanvas(FRAME_WIDTH, FRAME_HEIGHT)
  private ctx: SKRSContext2D = this.canvas.getContext('2d')

  /** Draw frame `id`; `label` and `sendMs` only fill the masked top band. */
  draw(id: number, toneHz: number, sendMs: number, label: string): void {
    const { ctx } = this
    ctx.fillStyle = BACKGROUND
    ctx.fillRect(0, 0, FRAME_WIDTH, FRAME_HEIGHT)
    drawStrip(id, sendMs, (x, y, w, h, white) => {
      ctx.fillStyle = white ? '#ffffff' : '#000000'
      ctx.fillRect(x, y, w, h)
    })
    ctx.fillStyle = '#ffffff'
    ctx.font = '16px sans-serif'
    ctx.fillText(`${label}  f=${id}  t=${Math.floor(sendMs) % 100000}ms`, 6, 58)

    // Colour bars, 8 x 80 px.
    BARS.forEach((colour, i) => {
      ctx.fillStyle = colour
      ctx.fillRect(i * 80, MASK_HEIGHT, 80, 40)
    })

    this.glyph(id, loudnessForFrame(id, toneHz))
  }

  /** Presence frame: the ⬡ face, a status word and up to three caption lines. */
  drawFace(id: number, loudness: number, status: string, captions: string[]): void {
    const { ctx } = this
    ctx.fillStyle = BACKGROUND
    ctx.fillRect(0, 0, FRAME_WIDTH, FRAME_HEIGHT)
    this.glyph(id, loudness)
    ctx.fillStyle = '#58c4dd'
    ctx.font = 'bold 20px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(status, FRAME_WIDTH / 2, 40)
    const lines = captions.slice(-2)
    if (lines.length) {
      ctx.fillStyle = 'rgba(16, 20, 24, 0.85)'
      ctx.fillRect(0, FRAME_HEIGHT - 66, FRAME_WIDTH, 58)
    }
    ctx.font = '18px sans-serif'
    lines.forEach((line, i) => {
      ctx.fillStyle = i === lines.length - 1 ? '#ffffff' : '#8a96a3'
      ctx.fillText(
        line.length > 62 ? `${line.slice(0, 59)}...` : line,
        FRAME_WIDTH / 2,
        FRAME_HEIGHT - 44 + (i - lines.length + 1) * 24 + 24
      )
    })
    ctx.textAlign = 'left'
  }

  /** ⬡: rotates slowly, breathes, and its edge ripples with the audio loudness. */
  private glyph(id: number, loudness: number): void {
    const { ctx } = this
    const t = id / FPS
    const cx = FRAME_WIDTH / 2
    const cy = 232
    const radius = 88 * (1 + 0.06 * Math.sin(2 * Math.PI * 0.25 * t))
    const rotation = 0.3 * t
    const ripple = 14 * loudness
    for (const [scale, width, colour] of [
      [1, 6, '#58c4dd'],
      [0.62, 3, '#2e7d93']
    ] as const) {
      ctx.beginPath()
      for (let i = 0; i <= 120; i++) {
        const a = (i / 120) * Math.PI * 2
        // A hexagon's radius at angle a, with a travelling ripple on top.
        const sector = (((a - rotation) % (Math.PI / 3)) + Math.PI / 3) % (Math.PI / 3)
        const hex = Math.cos(Math.PI / 6) / Math.cos(sector - Math.PI / 6)
        const r = radius * scale * hex + ripple * scale * Math.sin(6 * a - 8 * t)
        const x = cx + r * Math.cos(a)
        const y = cy + r * Math.sin(a)
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.closePath()
      ctx.lineWidth = width
      ctx.strokeStyle = colour
      ctx.stroke()
    }
    // A loudness bar along the bottom: a second, flat reading of the same number.
    ctx.fillStyle = '#58c4dd'
    ctx.fillRect(0, FRAME_HEIGHT - 8, Math.round(FRAME_WIDTH * loudness), 8)
  }

  /** The drawn frame as I420 in a fresh buffer. */
  toI420(): Uint8Array {
    const rgba = this.ctx.getImageData(0, 0, FRAME_WIDTH, FRAME_HEIGHT).data
    const data = new Uint8Array((FRAME_WIDTH * FRAME_HEIGHT * 3) / 2)
    rgbaToI420(
      { width: FRAME_WIDTH, height: FRAME_HEIGHT, data: rgba },
      { width: FRAME_WIDTH, height: FRAME_HEIGHT, data }
    )
    return data
  }
}

/** The luma plane of the exact source frame `id`, as it leaves the sender's converter. */
export function referenceLuma(scene: Scene, id: number, toneHz: number): Uint8Array {
  scene.draw(id, toneHz, 0, 'ref')
  return scene.toI420().subarray(0, FRAME_WIDTH * FRAME_HEIGHT)
}

/** An I420 frame as a PNG. */
export function i420ToPng(data: Uint8Array, width: number, height: number): Buffer {
  const canvas = createCanvas(width, height)
  const ctx = canvas.getContext('2d')
  const image = ctx.createImageData(width, height)
  i420ToRgba({ width, height, data }, { width, height, data: image.data })
  ctx.putImageData(image, 0, 0)
  return canvas.toBuffer('image/png')
}
