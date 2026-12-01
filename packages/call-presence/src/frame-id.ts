/**
 * The machine-readable strip across the top of every frame: two rows of 32
 * thick black/white cells, row 0 the frame id, row 1 the low 32 bits of the
 * send time (epoch ms). Cells are 20 px wide and tall at 640x360, big enough
 * that VP8 at a low bitrate (and a half-size simulcast layer) still decodes
 * them by averaging a block at each cell's centre.
 */

export const FRAME_WIDTH = 640;
export const FRAME_HEIGHT = 360;
export const STRIP_CELLS = 32;
/** Cell size at 640x360; other sizes scale. */
export const CELL = 20;
/** Everything above this row is non-deterministic (strip, clock text); SSIM starts below it. */
export const MASK_HEIGHT = 64;

/** Draw the strip bits as black/white cells via `fill(x, y, w, h, white)`. */
export function drawStrip(id: number, sendMs: number, fill: (x: number, y: number, w: number, h: number, white: boolean) => void): void {
  const rows = [id >>> 0, sendMs >>> 0];
  rows.forEach((value, row) => {
    for (let bit = 0; bit < STRIP_CELLS; bit++) {
      const set = ((value >>> (STRIP_CELLS - 1 - bit)) & 1) === 1;
      fill(bit * CELL, row * CELL, CELL, CELL, set);
    }
  });
}

/** Read the strip back from a luma plane of `width`x`height` (any size with the 640x360 aspect). */
export function decodeStrip(luma: Uint8Array | Uint8ClampedArray, width: number, height: number, stride = width): { id: number; sendMs: number } {
  const cellW = width / STRIP_CELLS;
  const cellH = (height * CELL) / FRAME_HEIGHT;
  const half = Math.max(1, Math.floor(Math.min(cellW, cellH) / 4));
  const read = (row: number): number => {
    let value = 0;
    for (let bit = 0; bit < STRIP_CELLS; bit++) {
      const cx = Math.floor((bit + 0.5) * cellW);
      const cy = Math.floor((row + 0.5) * cellH);
      let sum = 0;
      let n = 0;
      for (let y = cy - half; y <= cy + half; y++) {
        for (let x = cx - half; x <= cx + half; x++) {
          sum += luma[y * stride + x];
          n++;
        }
      }
      // Limited-range luma: black 16, white 235; the midpoint is 126.
      value = (value << 1) | (sum / n > 126 ? 1 : 0);
    }
    return value >>> 0;
  };
  return { id: read(0), sendMs: read(1) };
}
