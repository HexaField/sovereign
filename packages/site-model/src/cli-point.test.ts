import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from './cli.js'
import { RegisterError } from './register.js'
import {
  IMAGE,
  pixelOf,
  ROOM_CAMERA,
  roomToSite,
  writeRoomSite,
  Z_UP_MM,
  type RoomCamera,
  type RoomPoint
} from './testing/synthetic-site.js'

const CAMERA_B: RoomCamera = {
  position: [4.6, 1.5, 3.8],
  yawDeg: 29,
  pitchDeg: -1,
  rollDeg: -1,
  focalPx: 1560,
  k1: -0.04
}
const DOOR_TOP: RoomPoint = [2, 2, 0]

function record(c: RoomCamera): Record<string, unknown> {
  return {
    image: 'photos/x.jpg',
    sizePx: [IMAGE.widthPx, IMAGE.heightPx],
    exif: { make: 'Acme', model: 'RoomCam 7', focalEquiv: 26 },
    camera: {
      position: roomToSite(Z_UP_MM, c.position),
      yawDeg: c.yawDeg,
      pitchDeg: c.pitchDeg,
      rollDeg: c.rollDeg,
      focalPx: c.focalPx,
      k1: c.k1
    }
  }
}

function setup(manifest: Record<string, unknown> = { photoSources: ['plan'] }): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-model-point-'))
  writeRoomSite(dir, Z_UP_MM, { manifest, photos: { 'room-1': record(ROOM_CAMERA), 'room-2': record(CAMERA_B) } })
  writeFileSync(join(dir, 'ledger.json'), '[]\n')
  return dir
}

function point(args: string[]): { code: number; out: any } {
  const lines: string[] = []
  const code = run(['observe', 'point', ...args], (s) => lines.push(s))
  return { code, out: JSON.parse(lines.join('')) }
}

const px = (c: RoomCamera) =>
  pixelOf(c, DOOR_TOP)
    .map((v) => v.toFixed(2))
    .join(',')

describe('observe point', () => {
  it('prints the position and the sigma of two pixels, in the site units, and writes nothing', () => {
    const dir = setup()
    const r = point([
      '--site',
      dir,
      '--item',
      'door/top-left',
      '--field',
      'position',
      '--pixel',
      `room-1:${px(ROOM_CAMERA)}`,
      '--pixel',
      `room-2:${px(CAMERA_B)}`
    ])
    expect(r.code).toBe(0)
    expect(r.out.ok).toBe(true)
    expect(r.out.method).toBe('ray')
    const truth = roomToSite(Z_UP_MM, DOOR_TOP)
    r.out.position.forEach((v: number, i: number) => expect(Math.abs(v - truth[i]!)).toBeLessThan(5))
    expect(r.out.sigma).toBeGreaterThan(0)
    expect(readFileSync(join(dir, 'ledger.json'), 'utf8')).toBe('[]\n')
  })

  it('--add appends a ray observation with the first photo source of the manifest', () => {
    const dir = setup()
    const r = point([
      '--site',
      dir,
      '--item',
      'door/top-left',
      '--field',
      'position',
      '--add',
      '--pixel',
      `room-1:${px(ROOM_CAMERA)}`,
      '--pixel',
      `room-2:${px(CAMERA_B)}`
    ])
    expect(r.code).toBe(0)
    expect(r.out.ledger.state).toBe('accepted')
    expect(r.out.ledger.record).toMatchObject({
      item: 'door/top-left',
      field: 'position',
      method: 'ray',
      source: 'plan',
      photo: 'room-1'
    })
    expect(r.out.ledger.record.value).toEqual(r.out.position)
    expect(r.out.ledger.record.sigma).toBe(r.out.sigma)
    expect(JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'))).toHaveLength(1)
  })

  it('one pixel and --surface ground gives a ray-surface observation; --source overrides the manifest', () => {
    const dir = setup()
    const floor: RoomPoint = [2.5, 0, 1]
    const pixel = pixelOf(ROOM_CAMERA, floor).join(',')
    const r = point([
      '--site',
      dir,
      '--item',
      'mark',
      '--field',
      'position',
      '--surface',
      'ground',
      '--source',
      'tape',
      '--add',
      '--pixel',
      `room-1:${pixel}`
    ])
    expect(r.code).toBe(0)
    expect(r.out.method).toBe('ray-surface')
    expect(r.out.ledger.record).toMatchObject({ method: 'ray-surface', source: 'tape' })
    const truth = roomToSite(Z_UP_MM, floor)
    r.out.position.forEach((v: number, i: number) => expect(Math.abs(v - truth[i]!)).toBeLessThan(5))
  })

  it('--surface z=<v> reads the height in site units', () => {
    const dir = setup()
    const pixel = pixelOf(ROOM_CAMERA, [2.5, 0.5, 1]).join(',')
    const r = point([
      '--site',
      dir,
      '--item',
      'm',
      '--field',
      'position',
      '--surface',
      'z=500',
      '--pixel',
      `room-1:${pixel}`
    ])
    expect(r.out.position[2]).toBeCloseTo(500, 1)
  })

  it('a refusal exits 2 with the reason, and --add writes nothing', () => {
    const dir = setup()
    const r = point([
      '--site',
      dir,
      '--item',
      'm',
      '--field',
      'position',
      '--add',
      '--surface',
      'z=5000',
      '--pixel',
      `room-1:${pixelOf(ROOM_CAMERA, [2.5, 0, 1]).join(',')}`
    ])
    expect(r.code).toBe(2)
    expect(r.out).toMatchObject({ ok: false, reason: 'behind-camera' })
    expect(r.out.message).toMatch(/behind/)
    expect(readFileSync(join(dir, 'ledger.json'), 'utf8')).toBe('[]\n')
  })

  it('bad input throws (exit 1): no source, no pixel, a bad pixel, a surface with two photos', () => {
    const dir = setup({})
    const base = ['--site', dir, '--item', 'm', '--field', 'position']
    const ok = ['--pixel', `room-1:${px(ROOM_CAMERA)}`]
    expect(() => run(['observe', 'point', ...base, '--add', ...ok], () => {})).toThrow(RegisterError)
    expect(() => run(['observe', 'point', ...base], () => {})).toThrow(/--pixel/)
    expect(() => run(['observe', 'point', ...base, '--pixel', 'room-1:12'], () => {})).toThrow(/pixel/)
    expect(() => run(['observe', 'point', ...base, '--pixel', 'ghost:1,2'], () => {})).toThrow(/ghost/)
    expect(() =>
      run(['observe', 'point', ...base, '--surface', 'ground', ...ok, '--pixel', `room-2:${px(CAMERA_B)}`], () => {})
    ).toThrow(/surface/)
    expect(() => run(['observe', 'point', ...base, '--surface', 'wall', ...ok], () => {})).toThrow(/surface/)
  })
})
