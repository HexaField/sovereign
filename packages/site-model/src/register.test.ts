import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  register,
  RegisterError,
  type CandidateInput,
  type CorrespondenceInput,
  type RegisterResult
} from './register.js'
import { loadSite, SiteError, type Site } from './site.js'
import {
  gaussian,
  pixelOf,
  ROOM_ANCHORS,
  ROOM_CAMERA,
  roomToSite,
  writeRoomSite,
  Y_UP_METRES,
  Z_UP_MM,
  type RoomAnchor,
  type RoomSiteOptions,
  type Variant
} from './testing/synthetic-site.js'

function makeSite(v: Variant, opts: RoomSiteOptions = {}): Site {
  const dir = mkdtempSync(join(tmpdir(), 'site-model-'))
  writeRoomSite(dir, v, opts)
  return loadSite(dir)
}

/** Correspondences for the anchors, from the true camera, with Gaussian noise. */
function correspondences(
  anchors: readonly RoomAnchor[] = ROOM_ANCHORS,
  noisePx = 3,
  seed = 7,
  camera = ROOM_CAMERA
): CorrespondenceInput[] {
  const rand = gaussian(seed)
  return anchors.map((a) => ({ anchor: a.id, pixel: pixelOf(camera, a.p, noisePx, rand) }))
}

const one = (c: CorrespondenceInput[], label = 'given'): CandidateInput[] => [{ label, correspondences: c }]

/** A result camera back in room coordinates (metres, Y up). */
function inRoom(
  v: Variant,
  r: RegisterResult
): { position: number[]; yawDeg: number; pitchDeg: number; rollDeg: number; focalPx: number; k1: number } {
  const c = r.camera!
  const s = v.units === 'mm' ? 1 / 1000 : 1
  const [x, y, z] = c.position.map((n) => n * s) as [number, number, number]
  return { ...c, position: v.up === 'y' ? [x, y, z] : [x, z, -y] }
}

function gate(r: RegisterResult, name: string): { pass: boolean; message: string } {
  return r.registration.gates.find((g) => g.name === name)!
}

describe.each([
  ['a Y-up site in metres', Y_UP_METRES],
  ['a Z-up site in millimetres', Z_UP_MM]
])('solver on %s', (_name, v) => {
  it('recovers the camera, the focal length and k1', () => {
    const site = makeSite(v)
    const r = register(site, { photo: 'room-1', candidates: one(correspondences()) })
    expect(r.reasons).toEqual([])
    expect(r.ok).toBe(true)
    const c = inRoom(v, r)
    // 3 px of noise on a camera 6 m from the room leaves about 0.1 m along the line of sight
    for (let i = 0; i < 3; i++) expect(Math.abs(c.position[i]! - ROOM_CAMERA.position[i]!)).toBeLessThan(0.2)
    expect(Math.abs(c.yawDeg - ROOM_CAMERA.yawDeg)).toBeLessThan(1)
    expect(Math.abs(c.pitchDeg - ROOM_CAMERA.pitchDeg)).toBeLessThan(1)
    expect(Math.abs(c.rollDeg - ROOM_CAMERA.rollDeg)).toBeLessThan(1)
    expect(Math.abs(c.focalPx / ROOM_CAMERA.focalPx - 1)).toBeLessThan(0.02)
    expect(Math.abs(c.k1 - ROOM_CAMERA.k1)).toBeLessThan(0.02)
    expect(r.registration.rmsPx).toBeLessThan(5)
    expect(r.registration.lensPrior.origin).toBe('profile')
  })
})

describe('unit and axis conversion', () => {
  it('gives the same camera in both frames, converted', () => {
    const a = register(makeSite(Y_UP_METRES), { photo: 'room-1', candidates: one(correspondences()) })
    const b = register(makeSite(Z_UP_MM), { photo: 'room-1', candidates: one(correspondences()) })
    const ca = inRoom(Y_UP_METRES, a)
    const cb = inRoom(Z_UP_MM, b)
    for (let i = 0; i < 3; i++) expect(ca.position[i]!).toBeCloseTo(cb.position[i]!, 4)
    expect(ca.yawDeg).toBeCloseTo(cb.yawDeg, 3)
    expect(ca.focalPx).toBeCloseTo(cb.focalPx, 1)
    // The site-frame numbers differ by the conversion alone
    expect(b.camera!.position[2]).toBeCloseTo(a.camera!.position[1] * 1000, 2)
    expect(b.camera!.position[1]).toBeCloseTo(-a.camera!.position[2] * 1000, 2)
  })

  it('reports lengths in the site units', () => {
    const r = register(makeSite(Z_UP_MM), { photo: 'room-1', candidates: one(correspondences()) })
    expect(r.registration.heightAboveGround).toBeGreaterThan(1400)
    expect(r.registration.heightAboveGround).toBeLessThan(1600)
  })
})

describe('gates', () => {
  const site = makeSite(Y_UP_METRES)

  it('refuses an RMS above the limit', () => {
    const r = register(site, { photo: 'room-1', candidates: one(correspondences(ROOM_ANCHORS, 40)) })
    expect(r.ok).toBe(false)
    expect(gate(r, 'rms').pass).toBe(false)
    expect(r.camera).toBeUndefined()
    // The residuals come back with the refusal
    expect(r.registration.correspondences).toHaveLength(12)
  })

  it('refuses fewer than 8 correspondences', () => {
    const r = register(site, { photo: 'room-1', candidates: one(correspondences(ROOM_ANCHORS.slice(0, 7))) })
    expect(gate(r, 'count').pass).toBe(false)
    expect(r.ok).toBe(false)
  })

  it('refuses fewer than 10 degrees of freedom even with 8 correspondences', () => {
    const r = register(site, { photo: 'room-1', candidates: one(correspondences(ROOM_ANCHORS.slice(0, 8))) })
    expect(gate(r, 'count').pass).toBe(true)
    expect(r.registration.dof).toBe(8)
    expect(gate(r, 'dof').pass).toBe(false)
    expect(r.ok).toBe(false)
  })

  it('counts a free top height as an unknown', () => {
    // Twelve anchors, but the first four have a top pixel each: 16 observations, 8 + 4 free heights + k1... 12 unknowns
    const verticals: RoomAnchor[] = ROOM_ANCHORS.map((a, i) => (i < 4 ? { ...a, kind: 'vertical' } : a))
    const s = makeSite(Y_UP_METRES, { anchors: verticals })
    const corr = correspondences().map((c, i) =>
      i < 4
        ? {
            ...c,
            top: pixelOf(
              ROOM_CAMERA,
              [ROOM_ANCHORS[i]!.p[0], ROOM_ANCHORS[i]!.p[1] + 0.2, ROOM_ANCHORS[i]!.p[2]],
              3,
              gaussian(i + 50)
            )
          }
        : c
    )
    const r = register(s, { photo: 'room-1', candidates: one(corr) })
    expect(r.registration.dof).toBe(2 * 16 - (8 + 4))
    expect(r.registration.free.filter((f) => f.kind === 'top')).toHaveLength(4)
    for (const f of r.registration.free) expect(f.value).toBeGreaterThan(0.1) // the top is above the base
    for (const f of r.registration.free) expect(Math.abs(f.value - 0.2)).toBeLessThan(0.1)
  })

  it('refuses a residual above 3 times the median and names the anchor', () => {
    const c = correspondences()
    c[4]!.pixel = [c[4]!.pixel[0] + 80, c[4]!.pixel[1]]
    const r = register(site, { photo: 'room-1', candidates: one(c) })
    expect(r.ok).toBe(false)
    const g = gate(r, 'outlier')
    expect(g.pass).toBe(false)
    expect(g.message).toContain(ROOM_ANCHORS[4]!.id)
    expect(r.camera).toBeUndefined()
  })

  it('refuses anchors on one wall by the depth spread, and says what is missing', () => {
    const wall = ROOM_ANCHORS.filter((a) => a.p[2] === 0)
    expect(wall.length).toBeGreaterThanOrEqual(6)
    // A frontal view of the back wall
    const front = {
      ...ROOM_CAMERA,
      position: [2.5, 1.4, 3.9] as [number, number, number],
      yawDeg: 0,
      pitchDeg: 0,
      rollDeg: 0
    }
    const extra: RoomAnchor[] = [
      { id: 'wall-extra-1', p: [0.5, 0.3, 0] },
      { id: 'wall-extra-2', p: [4.5, 0.3, 0] },
      { id: 'wall-extra-3', p: [0.5, 2.3, 0] },
      { id: 'wall-extra-4', p: [4.5, 2.3, 0] }
    ]
    const anchors = [...wall, ...extra]
    const s = makeSite(Y_UP_METRES, { anchors })
    const r = register(s, { photo: 'room-1', candidates: one(correspondences(anchors, 3, 7, front)) })
    expect(r.ok).toBe(false)
    const g = gate(r, 'depth-spread')
    expect(g.pass).toBe(false)
    expect(g.message).toContain('add points nearer or further')
  })

  it('refuses a frontal plane by the standard error even at a low RMS', () => {
    const front = {
      ...ROOM_CAMERA,
      position: [2.5, 1.4, 3.9] as [number, number, number],
      yawDeg: 0,
      pitchDeg: 0,
      rollDeg: 0
    }
    const anchors: RoomAnchor[] = []
    for (const x of [0.4, 1.6, 2.8, 4.0, 4.6])
      for (const y of [0.3, 1.3, 2.3]) anchors.push({ id: `w-${x}-${y}`, p: [x, y, 0] })
    // The depth-spread gate is relaxed so the standard-error gate is the one that speaks
    const s = makeSite(Y_UP_METRES, { anchors, manifest: { gates: { depthSpread: 1 } } })
    const r = register(s, { photo: 'room-1', candidates: one(correspondences(anchors, 1, 3, front)) })
    expect(r.registration.rmsPx).toBeLessThan(5)
    expect(gate(r, 'rms').pass).toBe(true)
    expect(gate(r, 'depth-spread').pass).toBe(true)
    expect(gate(r, 'standard-error-position').pass).toBe(false)
    expect(r.ok).toBe(false)
    expect(r.camera).toBeUndefined()
  })

  it('accepts the same room view with a good spread: the standard errors are inside the limits', () => {
    const r = register(site, { photo: 'room-1', candidates: one(correspondences()) })
    expect(gate(r, 'standard-error-height').pass).toBe(true)
    expect(gate(r, 'standard-error-position').pass).toBe(true)
    expect(gate(r, 'depth-spread').pass).toBe(true)
    expect(r.registration.standardError.height!).toBeLessThan(0.05)
  })

  it('takes the gate values from the manifest', () => {
    const s = makeSite(Y_UP_METRES, { manifest: { gates: { rmsPx: 0.1 } } })
    const r = register(s, { photo: 'room-1', candidates: one(correspondences()) })
    expect(gate(r, 'rms').pass).toBe(false)
  })
})

describe('ambiguous labels', () => {
  const site = makeSite(Y_UP_METRES)
  const good = correspondences()
  // The door's two bottom corners swapped: a wrong reading of the labels
  const swapped = good.map((c) =>
    c.anchor === 'door-bottom-left'
      ? { ...c, anchor: 'door-bottom-right' }
      : c.anchor === 'door-bottom-right'
        ? { ...c, anchor: 'door-bottom-left' }
        : c
  )

  it('keeps the lowest RMS and reports the runner-up', () => {
    const r = register(site, {
      photo: 'room-1',
      candidates: [
        { label: 'swapped', correspondences: swapped },
        { label: 'as-picked', correspondences: good }
      ]
    })
    expect(r.registration.label).toBe('as-picked')
    expect(r.registration.runnerUp!.label).toBe('swapped')
    expect(r.registration.runnerUp!.rmsPx).toBeGreaterThan(1.3 * r.registration.rmsPx)
    expect(gate(r, 'runner-up').pass).toBe(true)
    expect(r.ok).toBe(true)
  })

  it('refuses a result whose runner-up is under 1.3 times as bad', () => {
    const r = register(site, {
      photo: 'room-1',
      candidates: [
        { label: 'first', correspondences: good },
        { label: 'second', correspondences: good }
      ]
    })
    expect(gate(r, 'runner-up').pass).toBe(false)
    expect(r.ok).toBe(false)
    expect(r.registration.runnerUp).not.toBeNull()
    expect(r.reasons.join(' ')).toContain('runner-up')
  })
})

describe('anchors, shifts and ground', () => {
  it('uses only anchors whose source is allowed and whose sigma is small', () => {
    const anchors: RoomAnchor[] = ROOM_ANCHORS.map((a, i) =>
      i === 0 ? { ...a, source: 'plan' } : i === 1 ? { ...a, sigma: 0.2 } : a
    )
    const s = makeSite(Y_UP_METRES, { anchors })
    expect(() => register(s, { photo: 'room-1', candidates: one(correspondences()) })).toThrow(
      /back-right-floor.*cannot anchor/
    )
    const c = correspondences().filter((x) => x.anchor !== 'back-right-floor')
    expect(() => register(s, { photo: 'room-1', candidates: one(c) })).toThrow(/back-right-ceiling.*cannot anchor/)
  })

  it('rejects an unknown anchor and an unknown photo', () => {
    const s = makeSite(Y_UP_METRES)
    expect(() => register(s, { photo: 'room-1', candidates: one([{ anchor: 'nope', pixel: [1, 1] }]) })).toThrow(
      RegisterError
    )
    expect(() => register(s, { photo: 'missing', candidates: one(correspondences()) })).toThrow(/not in photos.json/)
  })

  it('solves a shared shift: a group of points whose common position is unknown', () => {
    // Four floor marks, 0.5 m apart along x, whose true place is 0.5 m further along x than the site says
    const marks: RoomAnchor[] = [0, 1, 2, 3].map((i) => ({
      id: `mark-${i}`,
      p: [2.5 + i * 0.5, 0, 1.5] as [number, number, number],
      kind: 'ground',
      source: 'plan',
      sigma: 0.3
    }))
    const anchors = [...ROOM_ANCHORS, ...marks]
    const s = makeSite(Y_UP_METRES, { anchors })
    const trueMarks = marks.map((m) => ({ ...m, p: [m.p[0] + 0.5, 0, 1.5] as [number, number, number] }))
    const rand = gaussian(11)
    const list: CorrespondenceInput[] = [
      ...correspondences(),
      ...trueMarks.map((m) => ({
        anchor: m.id,
        pixel: pixelOf(ROOM_CAMERA, m.p, 3, rand),
        shift: { x: 'marks-along', z: 'marks-across' }
      }))
    ]
    const r = register(s, { photo: 'room-1', candidates: one(list) })
    expect(r.ok).toBe(true)
    const along = r.registration.free.find((f) => f.name === 'marks-along')!
    expect(along.axis).toBe('x')
    expect(Math.abs(along.value - 0.5)).toBeLessThan(0.08)
    // Without the shifts, an ineligible anchor is refused
    expect(() =>
      register(s, {
        photo: 'room-1',
        candidates: one([...correspondences(), { anchor: 'mark-0', pixel: [900, 1000] }])
      })
    ).toThrow(/mark-0.*cannot anchor/)
  })

  it('takes the height of a ground anchor from the ground surface', () => {
    // A rise of 0.3 m under the marks: ground spots at 0.3 m
    const mark: RoomAnchor = { id: 'mark', p: [3, 0.3, 1.5], kind: 'ground', source: 'tape' }
    const spots = [
      { p: [0, 0.3, 0] as [number, number, number] },
      { p: [5, 0.3, 0] as [number, number, number] },
      { p: [0, 0.3, 4] as [number, number, number] },
      { p: [5, 0.3, 4] as [number, number, number] }
    ]
    const s = makeSite(Y_UP_METRES, { anchors: [...ROOM_ANCHORS, mark], ground: spots })
    expect(s.ground.heightAt(3, -1.5)).toBeCloseTo(0.3) // engine frame: Y = -z
    const list = [...correspondences(), { anchor: 'mark', pixel: pixelOf(ROOM_CAMERA, [3, 0.3, 1.5], 3, gaussian(5)) }]
    const r = register(s, { photo: 'room-1', candidates: one(list) })
    expect(r.ok).toBe(true)
    // The mark's residual is small only when its height was taken as 0.3 m above the zero plane
    const res = r.registration.correspondences.find((c) => c.anchor === 'mark')!
    expect(res.residualPx).toBeLessThan(12)
    expect(r.registration.heightAboveGround).toBeCloseTo(ROOM_CAMERA.position[1] - 0.3, 1)
  })

  it('fits a free ground height', () => {
    const mark: RoomAnchor = { id: 'mark', p: [3, 0.3, 1.5], kind: 'ground', source: 'tape' }
    const s = makeSite(Y_UP_METRES, { anchors: [...ROOM_ANCHORS, mark] })
    const list = [
      ...correspondences(),
      { anchor: 'mark', pixel: pixelOf(ROOM_CAMERA, [3, 0.3, 1.5], 1, gaussian(5)), freeHeight: true }
    ]
    const r = register(s, { photo: 'room-1', candidates: one(list) })
    const f = r.registration.free.find((x) => x.kind === 'ground')!
    expect(Math.abs(f.value - 0.3)).toBeLessThan(0.1)
  })

  it('holds the focal length at the lens prior with fixFocal, and reports it', () => {
    const s = makeSite(Y_UP_METRES)
    const free = register(s, { photo: 'room-1', candidates: one(correspondences()) })
    const fixed = register(s, { photo: 'room-1', candidates: one(correspondences()), fixFocal: true })
    expect(fixed.registration.rmsPx).toBeGreaterThan(free.registration.rmsPx)
    expect(fixed.registration.lensPrior.focalPx).toBe(1500)
    expect(fixed.registration.warnings.join(' ')).toContain('held at the lens prior')
  })

  it('starts from a prior position and heading', () => {
    const [px, py, pz] = ROOM_CAMERA.position
    const s = makeSite(Y_UP_METRES, {
      photos: {
        'room-2': {
          sizePx: [2000, 1500],
          exif: { make: 'Acme', model: 'RoomCam 7', focalEquiv: 26 },
          prior: { position: [px + 0.6, py, pz - 0.5], yawDeg: -35 }
        }
      }
    })
    const r = register(s, { photo: 'room-2', candidates: one(correspondences()) })
    expect(r.ok).toBe(true)
    expect(Math.abs(r.camera!.position[0] - px)).toBeLessThan(0.2)
  })
})

describe('site loader', () => {
  it('treats missing optional files as empty and names the file of a bad one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-model-'))
    expect(() => loadSite(dir)).toThrow(/site.json: file is missing/)
    writeRoomSite(dir, Y_UP_METRES, {
      anchors: [
        { id: 'a', p: [0, 0, 0] },
        { id: 'a', p: [1, 0, 0] }
      ]
    })
    expect(() => loadSite(dir)).toThrow(/anchors.json: id "a" is not unique/)
  })

  it('refuses an anchor source that the manifest does not list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-model-'))
    writeRoomSite(dir, Y_UP_METRES, { anchors: [{ id: 'a', p: [0, 0, 0], source: 'rumour' }] })
    expect(() => loadSite(dir)).toThrow(SiteError)
  })

  it('converts positions to the engine frame', () => {
    const s = makeSite(Z_UP_MM)
    const a = s.anchorById.get('door-top-left')!
    ;[2, 0, 2].forEach((v, i) => expect(a.position[i]!).toBeCloseTo(v, 9))
    expect(a.sigma).toBeCloseTo(0.005)
    ;[2000, 0, 2000].forEach((v, i) => expect(roomToSite(Z_UP_MM, [2, 2, 0])[i]!).toBeCloseTo(v, 9))
  })
})

describe('anchor sigma in the fit', () => {
  const withSigma = (sigma: number, manifest: Record<string, unknown> = {}): Site =>
    makeSite(Y_UP_METRES, {
      anchors: ROOM_ANCHORS.map((a) => ({ ...a, sigma })),
      manifest: { anchorMaxSigma: 0.05, ...manifest }
    })
  const run = (site: Site): RegisterResult =>
    register(site, { photo: 'room-1', candidates: one(correspondences(ROOM_ANCHORS, 3, 7)) })

  it('gives a larger standard error of camera height and position for anchors known to 50 mm than to 5 mm', () => {
    const fine = run(withSigma(0.005)).registration
    const coarse = run(withSigma(0.05)).registration
    expect(coarse.standardError.height!).toBeGreaterThan(fine.standardError.height!)
    for (let i = 0; i < 3; i++) {
      expect(coarse.standardError.position[i]!).toBeGreaterThan(fine.standardError.position[i]!)
    }
    // The pixels and their noise are the same, so the RMS does not move
    expect(coarse.rmsPx).toBeCloseTo(fine.rmsPx, 0)
  })

  it('lets a gate refuse the 50 mm site and pass the 5 mm site', () => {
    const fine = run(withSigma(0.005)).registration.standardError
    const coarse = run(withSigma(0.05)).registration.standardError
    const limit = (fine.height! + coarse.height!) / 2
    const gates = { seHeight: limit }
    const a = run(withSigma(0.005, { gates }))
    const b = run(withSigma(0.05, { gates }))
    expect(gate(a, 'standard-error-height').pass).toBe(true)
    expect(gate(b, 'standard-error-height').pass).toBe(false)
    expect(b.ok).toBe(false)
  })

  it('pulls the camera less from a moved anchor with a large sigma than from one with a small sigma', () => {
    const moved = 5
    const relaxed = { gates: { rmsPx: 1e4, residualFactor: 1e4, seHeight: 10, sePosition: 10, depthSpread: 1 } }
    const fit = (sigma: number, shift: number): number[] => {
      const anchors = ROOM_ANCHORS.map((a, i) =>
        i === moved
          ? { ...a, sigma, p: [a.p[0] + shift, a.p[1], a.p[2]] as [number, number, number] }
          : { ...a, sigma: 0.005 }
      )
      const s = makeSite(Y_UP_METRES, { anchors, manifest: { anchorMaxSigma: 0.05, ...relaxed } })
      return run(s).camera!.position
    }
    const reference = fit(0.005, 0)
    const pull = (p: number[]): number => Math.hypot(...p.map((v, i) => v - reference[i]!))
    const small = pull(fit(0.005, 0.06))
    const large = pull(fit(0.05, 0.06))
    expect(small).toBeGreaterThan(0)
    expect(large).toBeLessThan(small)
  })
})
