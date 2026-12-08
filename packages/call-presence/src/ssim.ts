/** Mean SSIM of two luma planes over rows `fromRow..height`, in 8x8 blocks (a coarse but stable measure). */
export function ssim(
  a: Uint8Array | Uint8ClampedArray,
  b: Uint8Array,
  width: number,
  height: number,
  fromRow: number
): number {
  const C1 = (0.01 * 255) ** 2
  const C2 = (0.03 * 255) ** 2
  let total = 0
  let blocks = 0
  for (let by = fromRow; by + 8 <= height; by += 8) {
    for (let bx = 0; bx + 8 <= width; bx += 8) {
      let sa = 0,
        sb = 0,
        saa = 0,
        sbb = 0,
        sab = 0
      for (let y = by; y < by + 8; y++) {
        for (let x = bx; x < bx + 8; x++) {
          const p = a[y * width + x]
          const q = b[y * width + x]
          sa += p
          sb += q
          saa += p * p
          sbb += q * q
          sab += p * q
        }
      }
      const ma = sa / 64,
        mb = sb / 64
      const va = saa / 64 - ma * ma,
        vb = sbb / 64 - mb * mb,
        cov = sab / 64 - ma * mb
      total += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2))
      blocks++
    }
  }
  return total / blocks
}

/** Box-downscale a luma plane by an integer-ish factor to `w2`x`h2` (nearest block average). */
export function resizeLuma(src: Uint8Array, w: number, h: number, w2: number, h2: number): Uint8Array {
  const out = new Uint8Array(w2 * h2)
  for (let y = 0; y < h2; y++) {
    const y0 = Math.floor((y * h) / h2),
      y1 = Math.max(y0 + 1, Math.floor(((y + 1) * h) / h2))
    for (let x = 0; x < w2; x++) {
      const x0 = Math.floor((x * w) / w2),
        x1 = Math.max(x0 + 1, Math.floor(((x + 1) * w) / w2))
      let s = 0
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) s += src[yy * w + xx]
      out[y * w2 + x] = s / ((y1 - y0) * (x1 - x0))
    }
  }
  return out
}
