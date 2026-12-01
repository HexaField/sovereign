/**
 * The spike's frame: test pattern plus the ⬡ glyph, a pure function of
 * (frame id, tone). Only the strip (send time) and the label line depend on
 * anything else, and both sit above MASK_HEIGHT, which comparisons ignore.
 * So a receiver regenerates the exact source frame from the id it decodes.
 */

import { createCanvas, type Canvas, type SKRSContext2D } from "@napi-rs/canvas";
import { createRequire } from "node:module";
import { FPS, loudnessForFrame } from "./audio.ts";
import { drawStrip, FRAME_HEIGHT, FRAME_WIDTH, MASK_HEIGHT } from "./frame-id.ts";

const wrtc: any = createRequire(import.meta.url)("@roamhq/wrtc");
const { rgbaToI420, i420ToRgba } = wrtc.nonstandard as {
  rgbaToI420(input: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }, output: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }): void;
  i420ToRgba(input: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }, output: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }): void;
};

const BARS = ["#ffffff", "#e6e61a", "#1ae6e6", "#1ae61a", "#e61ae6", "#e61a1a", "#1a1ae6", "#101010"];
const BACKGROUND = "#101418";

export class Scene {
  readonly canvas: Canvas = createCanvas(FRAME_WIDTH, FRAME_HEIGHT);
  private ctx: SKRSContext2D = this.canvas.getContext("2d");

  /** Draw frame `id`; `label` and `sendMs` only fill the masked top band. */
  draw(id: number, toneHz: number, sendMs: number, label: string): void {
    const { ctx } = this;
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, FRAME_WIDTH, FRAME_HEIGHT);
    drawStrip(id, sendMs, (x, y, w, h, white) => {
      ctx.fillStyle = white ? "#ffffff" : "#000000";
      ctx.fillRect(x, y, w, h);
    });
    ctx.fillStyle = "#ffffff";
    ctx.font = "16px sans-serif";
    ctx.fillText(`${label}  f=${id}  t=${Math.floor(sendMs) % 100000}ms`, 6, 58);

    // Colour bars, 8 x 80 px.
    BARS.forEach((colour, i) => {
      ctx.fillStyle = colour;
      ctx.fillRect(i * 80, MASK_HEIGHT, 80, 40);
    });

    this.glyph(id, loudnessForFrame(id, toneHz));
  }

  /** ⬡: rotates slowly, breathes, and its edge ripples with the audio loudness. */
  private glyph(id: number, loudness: number): void {
    const { ctx } = this;
    const t = id / FPS;
    const cx = FRAME_WIDTH / 2;
    const cy = 232;
    const radius = 88 * (1 + 0.06 * Math.sin(2 * Math.PI * 0.25 * t));
    const rotation = 0.3 * t;
    const ripple = 14 * loudness;
    for (const [scale, width, colour] of [[1, 6, "#58c4dd"], [0.62, 3, "#2e7d93"]] as const) {
      ctx.beginPath();
      for (let i = 0; i <= 120; i++) {
        const a = (i / 120) * Math.PI * 2;
        // A hexagon's radius at angle a, with a travelling ripple on top.
        const sector = ((a - rotation) % (Math.PI / 3) + Math.PI / 3) % (Math.PI / 3);
        const hex = Math.cos(Math.PI / 6) / Math.cos(sector - Math.PI / 6);
        const r = (radius * scale * hex) + ripple * scale * Math.sin(6 * a - 8 * t);
        const x = cx + r * Math.cos(a);
        const y = cy + r * Math.sin(a);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.lineWidth = width;
      ctx.strokeStyle = colour;
      ctx.stroke();
    }
    // A loudness bar along the bottom: a second, flat reading of the same number.
    ctx.fillStyle = "#58c4dd";
    ctx.fillRect(0, FRAME_HEIGHT - 8, Math.round(FRAME_WIDTH * loudness), 8);
  }

  /** The drawn frame as I420 in a fresh buffer. */
  toI420(): Uint8Array {
    const rgba = this.ctx.getImageData(0, 0, FRAME_WIDTH, FRAME_HEIGHT).data;
    const data = new Uint8Array((FRAME_WIDTH * FRAME_HEIGHT * 3) / 2);
    rgbaToI420({ width: FRAME_WIDTH, height: FRAME_HEIGHT, data: rgba }, { width: FRAME_WIDTH, height: FRAME_HEIGHT, data });
    return data;
  }
}

/** The luma plane of the exact source frame `id`, as it leaves the sender's converter. */
export function referenceLuma(scene: Scene, id: number, toneHz: number): Uint8Array {
  scene.draw(id, toneHz, 0, "ref");
  return scene.toI420().subarray(0, FRAME_WIDTH * FRAME_HEIGHT);
}

/** An I420 frame as a PNG. */
export function i420ToPng(data: Uint8Array, width: number, height: number): Buffer {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(width, height);
  i420ToRgba({ width, height, data }, { width, height, data: image.data });
  ctx.putImageData(image, 0, 0);
  return canvas.toBuffer("image/png");
}
