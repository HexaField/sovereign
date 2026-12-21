import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Camera } from './camera.js'
import {
  imageCanvasCalibrate,
  imageCanvasDraw,
  imageCanvasGrid,
  imageCanvasRestore,
  readCalibration,
  type CalibrateRequest
} from './image-canvas.js'
import { COLOURS } from './scene.js'
import { imageCanvasTools } from './tools.js'
import {
  createSovereignMcpServer,
  SUBAGENT_SOVEREIGN_TOOLS,
  type SovereignToolDeps
} from '../claude-code/mcp-server.js'

let dir: string
let photo: string

/** A 400x225 mid-grey photo; its calibration is the wide-photo fixture scaled by one tenth. */
const request = (over: Partial<CalibrateRequest> = {}): CalibrateRequest => ({
  photo,
  focal35mm: 23,
  verticals: [
    [
      [243, 0],
      [239, 200]
    ],
    [
      [320, 0],
      [310, 159]
    ]
  ],
  baseDistanceM: 2,
  originEdgePx: [320, 148],
  occluders: [
    [
      [0, 0],
      [30, 0],
      [30, 20],
      [0, 20]
    ]
  ],
  ...over
})

const pixel = async (file: string, x: number, y: number) => {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const o = (y * info.width + x) * 3
  return [data[o], data[o + 1], data[o + 2]]
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-canvas-'))
  photo = path.join(dir, 'site.png')
  await sharp({ create: { width: 400, height: 225, channels: 3, background: { r: 128, g: 128, b: 128 } } })
    .png()
    .toFile(photo)
})

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('image_canvas_grid', () => {
  it('writes a scaled crop with yellow step lines and red lines every 250 px', async () => {
    const big = path.join(dir, 'big.png')
    await sharp({ create: { width: 600, height: 400, channels: 3, background: { r: 128, g: 128, b: 128 } } })
      .png()
      .toFile(big)
    const res = await imageCanvasGrid({ photo: big, box: [100, 50, 300, 350], step: 25, scale: 2 })
    expect(res.path).toBe(path.join(dir, 'big.grid-100-50-300-350.png'))
    const meta = await sharp(res.path).metadata()
    expect([meta.width, meta.height]).toEqual([400, 600])
    // Photo x = 125 is a step line (crop x 50); photo x = 250 is a red line (crop x 300); a row with no label.
    const [r, g, b] = await pixel(res.path, 50, 300)
    expect(r).toBeGreaterThan(160)
    expect(g).toBeGreaterThan(160)
    expect(b).toBeLessThan(130)
    const [rr, rg] = await pixel(res.path, 300, 300)
    expect(rr).toBeGreaterThan(170)
    expect(rg).toBeLessThan(90)
    // Off the grid the photo shows through.
    expect(await pixel(res.path, 63, 310)).toEqual([128, 128, 128])
  })

  it('refuses a relative path, a missing photo, a box outside the photo and a bad step', async () => {
    await expect(imageCanvasGrid({ photo: 'site.png', box: [0, 0, 10, 10] })).rejects.toThrow(
      /photo must be an absolute path/
    )
    await expect(imageCanvasGrid({ photo: path.join(dir, 'none.png'), box: [0, 0, 10, 10] })).rejects.toThrow(
      /does not exist/
    )
    await expect(imageCanvasGrid({ photo, box: [0, 0, 500, 10] })).rejects.toThrow(/inside the 400x225 photo/)
    await expect(imageCanvasGrid({ photo, box: [10, 10, 10, 50] })).rejects.toThrow(/x1 > x0/)
    await expect(imageCanvasGrid({ photo, box: [0, 0, 100, 100], step: 1 })).rejects.toThrow(/step/)
    await expect(imageCanvasGrid({ photo, box: [0, 0, 400, 225], scale: 30 })).rejects.toThrow(/8000/)
  })

  it('turns the photo upright by its EXIF orientation first', async () => {
    const rotated = path.join(dir, 'rot.jpg')
    await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 10, g: 10, b: 10 } } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toFile(rotated)
    // Upright it is 200x300: a box that fits only the upright photo.
    const res = await imageCanvasGrid({ photo: rotated, box: [0, 0, 200, 300], scale: 1 })
    expect((await sharp(res.path).metadata()).height).toBe(300)
  })
})

describe('image_canvas_calibrate', () => {
  it('writes <photo>.calib.json with the inputs and the derived camera, and returns the checks', async () => {
    const res = await imageCanvasCalibrate(
      request({
        checks: {
          widths: [{ basePx: [239, 200], sizeM: 0.09, measuredPx: 10 }],
          verticalBases: [{ basePx: [310, 159], expectedM: 2 }],
          edgePoints: [
            [320, 148],
            [300, 148]
          ]
        }
      })
    )
    expect(res.calibration).toBe(path.join(dir, 'site.calib.json'))
    expect(res.pitchDeg).toBeGreaterThan(0)
    expect(res.cameraHeightM).toBeGreaterThan(0)
    expect(res.checks.widths[0].predictedPx).toBeGreaterThan(0)
    expect(res.checks.widths[0].ratio).toBeCloseTo(res.checks.widths[0].predictedPx / 10, 2)
    expect(res.checks.verticalBases[0].xM).toBeGreaterThan(1.9)
    expect(res.checks.verticalBases[0].deltaM).toBeCloseTo(res.checks.verticalBases[0].xM - 2, 4)
    expect(res.checks.edge!.yM).toHaveLength(2)
    const { calibration, camera } = readCalibration(res.calibration)
    expect(calibration).toMatchObject({
      version: 1,
      photo,
      size: [400, 225],
      focal35mm: 23,
      baseDistanceM: 2,
      originEdgePx: [320, 148]
    })
    expect(calibration.occluders).toHaveLength(1)
    expect(camera).toBeInstanceOf(Camera)
    expect(camera.data.heightM).toBeCloseTo(res.cameraHeightM, 3)
    const a = camera.worldToDesign(camera.pixelToPlane(239, 200)!)
    expect(a[0]).toBeCloseTo(0, 9)
  })

  it('writes to `out` when given', async () => {
    const out = path.join(dir, 'sub', 'mine.json')
    expect((await imageCanvasCalibrate(request({ out }))).calibration).toBe(out)
    expect(fs.existsSync(out)).toBe(true)
  })

  it('needs a focal length from the EXIF or the call', async () => {
    await expect(imageCanvasCalibrate(request({ focal35mm: undefined }))).rejects.toThrow(
      /FocalLengthIn35mmFilm: pass focal35mm/
    )
  })

  it('reads the focal length from the EXIF of the photo', async () => {
    const withExif = path.join(dir, 'exif.jpg')
    await sharp({ create: { width: 400, height: 225, channels: 3, background: { r: 1, g: 1, b: 1 } } })
      .withExif({ IFD2: { FocalLengthIn35mmFilm: '23' } })
      .jpeg()
      .toFile(withExif)
    const res = await imageCanvasCalibrate(request({ photo: withExif, focal35mm: undefined }))
    expect(readCalibration(res.calibration).calibration.focal35mm).toBe(23)
  })

  it('refuses relative paths and input the camera cannot solve', async () => {
    await expect(imageCanvasCalibrate(request({ photo: 'site.png' }))).rejects.toThrow(/photo must be an absolute path/)
    await expect(imageCanvasCalibrate(request({ out: 'x.json' }))).rejects.toThrow(/out must be an absolute path/)
    await expect(imageCanvasCalibrate(request({ out: path.join(dir, 'x.txt') }))).rejects.toThrow(
      /out must end in .json/
    )
    await expect(imageCanvasCalibrate(request({ baseDistanceM: -1 }))).rejects.toThrow(/baseDistanceM/)
    await expect(imageCanvasCalibrate(request({ focal35mm: 0 }))).rejects.toThrow(/focal35mm/)
  })
})

describe('image_canvas_draw', () => {
  let calib: string
  beforeAll(async () => {
    calib = (await imageCanvasCalibrate(request())).calibration
  })

  const box = {
    x: [0.4, 1.6] as [number, number],
    y: [0.5, 1.5] as [number, number],
    z: [0, 0.4] as [number, number],
    colour: 'riser',
    topColour: [10, 200, 30]
  }
  const ground = {
    points: [
      [-40, -40, 0],
      [40, -40, 0],
      [40, 40, 0],
      [-40, 40, 0]
    ] as [any, any, any, any],
    colour: 'gravel'
  }

  async function topPixel() {
    const { camera } = readCalibration(calib)
    const [u, v] = camera.project(camera.designToWorld([1, 1, 0.4]))
    return [Math.round(u), Math.round(v)]
  }

  it('writes the guide and the lines next to the photo, at the photo size', async () => {
    const res = await imageCanvasDraw({ calibration: calib, boxes: [box], planes: [ground] })
    expect(res.guide).toBe(path.join(dir, 'site.guide.png'))
    expect(res.lines).toBe(path.join(dir, 'site.guide.lines.png'))
    for (const f of [res.guide, res.lines]) expect((await sharp(f).metadata()).width).toBe(400)
    const [u, v] = await topPixel()
    expect(await pixel(res.guide, u, v)).toEqual([10, 200, 30])
    // The ground plane covers the photo below the horizon; the sky stays the photo.
    expect(await pixel(res.guide, 200, 220)).toEqual([...COLOURS.gravel])
    expect(await pixel(res.guide, 200, 5)).toEqual([128, 128, 128])
  })

  it('pastes the occluders back from the photo, on the guide and on the lines', async () => {
    const res = await imageCanvasDraw({
      calibration: calib,
      boxes: [],
      planes: [
        {
          points: [
            [-50, 20, -1],
            [50, 20, -1],
            [50, 20, 100],
            [-50, 20, 100]
          ],
          colour: [255, 0, 0]
        }
      ]
    })
    // A wall 20 m away fills the picture; the occluder corner (0..30, 0..20) is the photo again.
    expect(await pixel(res.guide, 15, 10)).toEqual([128, 128, 128])
    expect(await pixel(res.guide, 15, 40)).toEqual([255, 0, 0])
    expect(await pixel(res.lines, 15, 10)).toEqual([128, 128, 128])
    expect(await pixel(res.lines, 15, 40)).toEqual([255, 255, 255])
  })

  it('draws the lines as dark outlines on white, and nothing else', async () => {
    const res = await imageCanvasDraw({ calibration: calib, boxes: [box], planes: [] })
    const [u, v] = await topPixel()
    expect(await pixel(res.lines, u, v)).toEqual([255, 255, 255])
    expect(await pixel(res.lines, 200, 220)).toEqual([255, 255, 255])
    const { data } = await sharp(res.lines).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    expect([...data].some((c) => c < 40)).toBe(true)
  })

  it('scales to cover width and height and cuts the centre', async () => {
    const out = path.join(dir, 'small', 'g.png')
    const res = await imageCanvasDraw({ calibration: calib, boxes: [box], planes: [], width: 160, height: 160, out })
    expect(res.guide).toBe(out)
    const meta = await sharp(out).metadata()
    expect([meta.width, meta.height]).toEqual([160, 160])
    const [u, v] = await topPixel()
    // Scale 160/225; the centre 160 columns of 284 remain.
    const s = 160 / 225
    const x = Math.round(u * s - (400 * s - 160) / 2)
    expect(await pixel(out, x, Math.round(v * s))).toEqual([10, 200, 30])
  })

  it('refuses bad requests with a message', async () => {
    await expect(imageCanvasDraw({ calibration: 'c.json', boxes: [], planes: [] })).rejects.toThrow(
      /calibration must be an absolute path/
    )
    await expect(imageCanvasDraw({ calibration: path.join(dir, 'gone.json'), boxes: [], planes: [] })).rejects.toThrow(
      /does not exist/
    )
    const junk = path.join(dir, 'junk.json')
    fs.writeFileSync(junk, '{"a":1}')
    await expect(imageCanvasDraw({ calibration: junk, boxes: [], planes: [] })).rejects.toThrow(
      /not an image canvas calibration/
    )
    fs.writeFileSync(junk, 'nope')
    await expect(imageCanvasDraw({ calibration: junk, boxes: [], planes: [] })).rejects.toThrow(/not valid JSON/)
    await expect(
      imageCanvasDraw({ calibration: calib, boxes: [{ ...box, colour: 'lava' }], planes: [] })
    ).rejects.toThrow(/unknown colour/)
    await expect(imageCanvasDraw({ calibration: calib, boxes: [], planes: [], width: 100 })).rejects.toThrow(
      /width and height together/
    )
    await expect(imageCanvasDraw({ calibration: calib, boxes: [], planes: [], width: 100, height: 8 })).rejects.toThrow(
      /height must be/
    )
    await expect(
      imageCanvasDraw({ calibration: calib, boxes: [], planes: [], out: path.join(dir, 'g.jpg') })
    ).rejects.toThrow(/out must end in .png/)
  })
})

describe('image_canvas_restore', () => {
  let calib: string
  let render: string
  beforeAll(async () => {
    calib = (await imageCanvasCalibrate(request())).calibration
    render = path.join(dir, 'render.png')
    await sharp({ create: { width: 400, height: 225, channels: 3, background: { r: 255, g: 0, b: 0 } } })
      .png()
      .toFile(render)
  })

  it('pastes the occluders and the kept ground over the render, and nothing else', async () => {
    const res = await imageCanvasRestore({ render, calibration: calib, keepGround: { yMax: 1.0 } })
    expect(res.path).toBe(path.join(dir, 'render.restored.png'))
    const { camera } = readCalibration(calib)
    // Occluder: the photo. Sky: still the render.
    expect(await pixel(res.path, 5, 5)).toEqual([128, 128, 128])
    expect(await pixel(res.path, 200, 40)).toEqual([255, 0, 0])
    // The mask edge is soft: across the occluder's right edge (x = 30) the colour passes through a mix.
    const edge = await pixel(res.path, 30, 5)
    expect(edge[1]).toBeGreaterThan(20)
    expect(edge[1]).toBeLessThan(110)
    // A ground pixel just inside Y <= 1 is the photo; one beyond it is the render.
    const inside = findGround(camera, 0.5)
    const outside = findGround(camera, 3)
    expect(await pixel(res.path, inside[0], inside[1])).toEqual([128, 128, 128])
    expect(await pixel(res.path, outside[0], outside[1])).toEqual([255, 0, 0])
  })

  it('keeps the whole render when nothing is kept except the occluders', async () => {
    const res = await imageCanvasRestore({ render, calibration: calib, out: path.join(dir, 'r2.png') })
    expect(await pixel(res.path, 300, 200)).toEqual([255, 0, 0])
  })

  it('maps a render of another size through the cover transform', async () => {
    const small = path.join(dir, 'small-render.png')
    await sharp({ create: { width: 160, height: 160, channels: 3, background: { r: 255, g: 0, b: 0 } } })
      .png()
      .toFile(small)
    const res = await imageCanvasRestore({ render: small, calibration: calib, keepGround: {} })
    expect(await pixel(res.path, 80, 150)).toEqual([128, 128, 128])
    expect(await pixel(res.path, 80, 5)).toEqual([255, 0, 0])
  })

  it('refuses relative paths and missing files', async () => {
    await expect(imageCanvasRestore({ render: 'r.png', calibration: calib })).rejects.toThrow(
      /render must be an absolute path/
    )
    await expect(imageCanvasRestore({ render, calibration: path.join(dir, 'gone.json') })).rejects.toThrow(
      /does not exist/
    )
  })
})

/** A pixel of the ground at design Y close to `y`, at the horizontal middle of the photo. */
function findGround(camera: Camera, y: number): [number, number] {
  for (let v = 224; v > 0; v--) {
    const g = camera.pixelToPlane(200, v, 0)
    if (g && camera.worldToDesign(g)[1] >= y) return [200, v]
  }
  throw new Error('no ground pixel')
}

describe('MCP registration', () => {
  it('offers four tools, in every thread and without any deps, but not to subagents', () => {
    expect(imageCanvasTools().map((t) => t.name)).toEqual([
      'image_canvas_grid',
      'image_canvas_calibrate',
      'image_canvas_draw',
      'image_canvas_restore'
    ])
    const none = (() => undefined) as any
    const server = createSovereignMcpServer({
      currentSessionKey: () => undefined,
      cron: none,
      sessions: none,
      agents: none,
      notifications: none,
      planning: none,
      orgs: none,
      meetings: none,
      browser: none
    } as unknown as SovereignToolDeps)
    const names = Object.keys((server as any).instance?._registeredTools ?? {})
    for (const n of ['image_canvas_grid', 'image_canvas_calibrate', 'image_canvas_draw', 'image_canvas_restore']) {
      expect(names).toContain(n)
      expect(SUBAGENT_SOVEREIGN_TOOLS).not.toContain(n)
    }
  })

  it('answers a bad call with an error result, not a throw', async () => {
    const draw = imageCanvasTools()[2]
    const res = await draw.handler({ calibration: 'relative.json', boxes: [], planes: [] }, {})
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toMatch(/absolute path/)
  })
})
