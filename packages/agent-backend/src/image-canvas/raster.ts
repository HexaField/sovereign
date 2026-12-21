// Pixel work for the image canvas, on sharp. Images travel as raw 8-bit RGB buffers; masks as 8-bit grey buffers.

import sharp from 'sharp'
import type { Px } from './camera.js'
import type { Rgb } from './scene.js'

export interface Raster {
  data: Buffer
  width: number
  height: number
}

/** Size of the photo after EXIF orientation, read from the header. */
export async function orientedSize(file: string): Promise<[number, number]> {
  const m = await sharp(file).metadata()
  if (!m.width || !m.height) throw new Error(`not a readable image: ${file}`)
  return (m.orientation ?? 1) >= 5 ? [m.height, m.width] : [m.width, m.height]
}

/** The photo as RGB, turned upright by its EXIF orientation. */
export async function loadRgb(file: string): Promise<Raster> {
  const { data, info } = await sharp(file).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

export function blank(width: number, height: number, rgb: Rgb): Raster {
  const data = Buffer.alloc(width * height * 3)
  for (let i = 0; i < data.length; i += 3) {
    data[i] = rgb[0]
    data[i + 1] = rgb[1]
    data[i + 2] = rgb[2]
  }
  return { data, width, height }
}

const pts = (poly: Px[]) => poly.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ')

const svgDoc = (width: number, height: number, body: string, background = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${background}${body}</svg>`

/** Fill each polygon with its colour and draw its outline, in the order given. */
export function polygonsSvg(
  width: number,
  height: number,
  polys: { px: Px[]; fill?: Rgb; stroke: Rgb; strokeWidth: number }[]
): string {
  const body = polys
    .map(
      (p) =>
        `<polygon points="${pts(p.px)}" fill="${p.fill ? `rgb(${p.fill.join(',')})` : 'none'}" ` +
        `stroke="rgb(${p.stroke.join(',')})" stroke-width="${p.strokeWidth}" stroke-linejoin="round" shape-rendering="crispEdges"/>`
    )
    .join('')
  return svgDoc(width, height, body)
}

/** A copy of `base` with an SVG of the same size drawn over it. */
export async function overlaySvg(base: Raster, svg: string): Promise<Raster> {
  const { data } = await sharp(base.data, { raw: { width: base.width, height: base.height, channels: 3 } })
    .composite([{ input: Buffer.from(svg) }])
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { data, width: base.width, height: base.height }
}

/** A mask (255 inside, 0 outside) of the polygons, antialiased at the edge. */
export async function polygonMask(width: number, height: number, polys: Px[][]): Promise<Buffer> {
  const body = polys.map((p) => `<polygon points="${pts(p)}" fill="white"/>`).join('')
  const svg = svgDoc(width, height, body, '<rect width="100%" height="100%" fill="black"/>')
  return sharp(Buffer.from(svg)).removeAlpha().greyscale().raw().toBuffer()
}

/** Gaussian blur of a mask. */
export function blurMask(mask: Buffer, width: number, height: number, sigma: number): Promise<Buffer> {
  return sharp(mask, { raw: { width, height, channels: 1 } })
    .blur(sigma)
    .toColourspace('b-w')
    .raw()
    .toBuffer()
}

/** `dst` with the pixels of `src` mixed in by `mask` (255 = all src). Both rasters have the same size. */
export function pasteThroughMask(dst: Raster, src: Raster, mask: Buffer): Raster {
  const out = Buffer.from(dst.data)
  for (let i = 0, p = 0; i < mask.length; i++, p += 3) {
    const m = mask[i]
    if (m === 0) continue
    if (m === 255) {
      out[p] = src.data[p]
      out[p + 1] = src.data[p + 1]
      out[p + 2] = src.data[p + 2]
      continue
    }
    const k = m / 255
    out[p] = Math.round(dst.data[p] * (1 - k) + src.data[p] * k)
    out[p + 1] = Math.round(dst.data[p + 1] * (1 - k) + src.data[p + 1] * k)
    out[p + 2] = Math.round(dst.data[p + 2] * (1 - k) + src.data[p + 2] * k)
  }
  return { data: out, width: dst.width, height: dst.height }
}

/** Scale to cover the target, then cut the centre out. */
export async function resizeCover(r: Raster, width: number, height: number): Promise<Raster> {
  if (r.width === width && r.height === height) return r
  const { data } = await sharp(r.data, { raw: { width: r.width, height: r.height, channels: 3 } })
    .resize(width, height, { fit: 'cover', position: 'centre', kernel: 'lanczos3' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { data, width, height }
}

export async function savePng(r: Raster, file: string): Promise<void> {
  await sharp(r.data, { raw: { width: r.width, height: r.height, channels: 3 } })
    .png()
    .toFile(file)
}

/** How a photo of `from` size maps into an output of `to` size when scaled to cover and centre-cropped. */
export function coverTransform(
  from: [number, number],
  to: [number, number]
): { scale: number; dx: number; dy: number } {
  const scale = Math.max(to[0] / from[0], to[1] / from[1])
  return { scale, dx: (from[0] * scale - to[0]) / 2, dy: (from[1] * scale - to[1]) / 2 }
}

export { svgDoc }
