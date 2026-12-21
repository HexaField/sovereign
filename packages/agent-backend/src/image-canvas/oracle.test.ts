// The TypeScript port against numbers made by the Python reference (the image-canvas repo's camera.py and canvas.py)
// for two real photos. The fixtures hold each photo's calibration input, the Python's derived values and checks, and
// every visible polygon of design.json in the reference's drawing order. No photo is needed.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { calibrateCamera, focalPixels, type Px } from './camera.js'
import { runChecks } from './image-canvas.js'
import { scenePolygons, type Box, type Plane } from './scene.js'

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const load = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))

const rel = (a: number, b: number) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-12)

const SIDE: Record<string, string> = { riser: 'riser', stringer: 'side-timber', edge: 'side-timber', wall: 'wall-face' }

for (const name of ['wide', 'close-up']) {
  describe(`oracle: ${name}`, () => {
    const o = load(`${name}.oracle.json`)
    const design = load(`${name}.design.json`)
    const camera = calibrateCamera({
      size: o.input.size,
      focalPx: focalPixels(o.input.focal35mm, o.input.size[0]),
      verticals: o.input.verticals,
      baseDistanceM: o.input.baseDistanceM,
      originEdgePx: o.input.originEdgePx
    })

    it('derives the same camera as the Python, to 1e-6 relative', () => {
      const d = camera.data
      expect(rel(d.focalPx, o.derived.focalPx)).toBeLessThan(1e-6)
      expect(rel(d.heightM, o.derived.heightM)).toBeLessThan(1e-6)
      expect(rel(camera.pitchDeg, o.derived.pitchDeg)).toBeLessThan(1e-6)
      d.verticalVanishingPoint!.forEach((v, i) => expect(rel(v, o.derived.vp[i])).toBeLessThan(1e-6))
      d.rotation.flat().forEach((v, i) => expect(Math.abs(v - o.derived.rotation.flat()[i])).toBeLessThan(1e-6))
      d.origin.forEach((v, i) =>
        expect(Math.abs(v - o.derived.origin[i])).toBeLessThan(1e-6 * Math.max(1, Math.abs(v)))
      )
    })

    it('matches the Python checks', () => {
      const c = o.checks
      const r = runChecks(camera, o.input.baseDistanceM, {
        widths: c.widths.map((w: any) => ({ basePx: w.basePx, sizeM: w.sizeM, measuredPx: w.measuredPx })),
        verticalBases: c.verticalBases.map((v: any) => ({ basePx: v.basePx })),
        edgePoints: c.edgePoints
      })
      r.widths.forEach((w, i) => expect(Math.abs(w.predictedPx - c.widths[i].predictedPx)).toBeLessThan(0.06))
      r.verticalBases.forEach((v, i) => expect(Math.abs(v.xM - c.verticalBases[i].xM)).toBeLessThan(1e-4))
      r.edge!.yM.forEach((y, i) => expect(Math.abs(y - c.edgeY[i])).toBeLessThan(1e-4))
    })

    it('matches height_above and project', () => {
      const g = camera.pixelToPlane(2750, 1760)!
      g.forEach((v, i) => expect(Math.abs(v - o.heightAbove.ground[i])).toBeLessThan(1e-9))
      expect(Math.abs(camera.heightAbove(g, o.heightAbove.v) - o.heightAbove.z)).toBeLessThan(1e-9)
      const px = camera.project(o.project.world)
      expect(Math.abs(px[0] - o.project.px[0])).toBeLessThan(1e-6)
      expect(Math.abs(px[1] - o.project.px[1])).toBeLessThan(1e-6)
    })

    it('projects design.json to the same polygons, to 1e-3 px', () => {
      const boxes: Box[] = design.members.map((m: any) => ({
        x: m.x,
        y: m.y,
        z: m.z,
        colour: SIDE[m.group],
        topColour: 'timber-top'
      }))
      const planes: Plane[] = design.surfaces.map((s: any) => ({
        points: [
          [s.x[0], s.y[0], s.z],
          [s.x[1], s.y[0], s.z],
          [s.x[1], s.y[1], s.z],
          [s.x[0], s.y[1], s.z]
        ],
        colour: s.kind === 'mulch' ? 'mulch' : s.kind === 'herbs' ? 'herbs' : 'gravel'
      }))
      const got = scenePolygons(camera, boxes, planes)
      expect(got.length).toBe(o.polygons.length)
      // The order differs only where the port draws horizontal planes first: compare in one canonical order.
      const key = (p: { depth: number; px: Px[] }) => [Math.round(p.depth * 1e5), ...p.px[0].map((v) => Math.round(v))]
      const canon = <T extends { depth: number; px: Px[] }>(l: T[]) =>
        [...l].sort((a, b) => {
          const ka = key(a)
          const kb = key(b)
          return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2]
        })
      const want = canon(o.polygons as { depth: number; px: Px[] }[])
      const have = canon(got)
      let worst = 0
      have.forEach((p, i) => {
        expect(p.px.length).toBe(want[i].px.length)
        p.px.forEach((v, j) => {
          worst = Math.max(worst, Math.abs(v[0] - want[i].px[j][0]), Math.abs(v[1] - want[i].px[j][1]))
        })
      })
      expect(worst).toBeLessThan(1e-3)
    })
  })
}
