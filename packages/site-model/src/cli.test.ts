import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { run } from './cli.js'
import { RegisterError } from './register.js'
import { gaussian, pixelOf, ROOM_ANCHORS, ROOM_CAMERA, writeRoomSite, Z_UP_MM } from './testing/synthetic-site.js'

function setup(): { dir: string; file: string; bad: string } {
  const dir = mkdtempSync(join(tmpdir(), 'site-model-cli-'))
  writeRoomSite(dir, Z_UP_MM)
  const rand = gaussian(5)
  const good = ROOM_ANCHORS.map((a) => ({ anchor: a.id, pixel: pixelOf(ROOM_CAMERA, a.p, 3, rand) }))
  const file = join(dir, 'good.json')
  writeFileSync(file, JSON.stringify({ correspondences: good }))
  // Every pixel moved by 300 px: no camera fits
  const bad = join(dir, 'bad.json')
  writeFileSync(
    bad,
    JSON.stringify({
      correspondences: good.map((c, i) => ({ ...c, pixel: [c.pixel[0] + (i % 2 ? 300 : -300), c.pixel[1]] }))
    })
  )
  return { dir, file, bad }
}

describe('register command', () => {
  it('prints the result and exits 0 for a registered photo, and writes nothing without --save', () => {
    const { dir, file } = setup()
    const out: string[] = []
    const code = run(['register', '--site', dir, '--photo', 'room-1', '--correspondences', file], (s) => out.push(s))
    expect(code).toBe(0)
    const result = JSON.parse(out.join(''))
    expect(result.ok).toBe(true)
    expect(result.camera.position).toHaveLength(3)
    expect(existsSync(join(dir, 'registrations'))).toBe(false)
    expect(JSON.parse(readFileSync(join(dir, 'photos.json'), 'utf8'))['room-1'].camera).toBeUndefined()
  })

  it('--save writes the camera, the registration and the reprojection file', () => {
    const { dir, file } = setup()
    const code = run(['register', '--site', dir, '--photo', 'room-1', '--correspondences', file, '--save'], () => {})
    expect(code).toBe(0)
    const photos = JSON.parse(readFileSync(join(dir, 'photos.json'), 'utf8'))
    expect(photos['room-1'].camera.focalPx).toBeGreaterThan(1000)
    expect(photos['room-1'].registration.rmsPx).toBeLessThan(20)
    const re = JSON.parse(readFileSync(join(dir, 'registrations', 'room-1.json'), 'utf8'))
    expect(re.anchors).toHaveLength(ROOM_ANCHORS.length)
  })

  it('exits 2 for a refusal, prints the reasons and no camera, and does not save', () => {
    const { dir, bad } = setup()
    const out: string[] = []
    const code = run(['register', '--site', dir, '--photo', 'room-1', '--correspondences', bad, '--save'], (s) =>
      out.push(s)
    )
    expect(code).toBe(2)
    const result = JSON.parse(out.join(''))
    expect(result.ok).toBe(false)
    expect(result.camera).toBeUndefined()
    expect(result.reasons.length).toBeGreaterThan(0)
    expect(existsSync(join(dir, 'registrations'))).toBe(false)
    expect(JSON.parse(readFileSync(join(dir, 'photos.json'), 'utf8'))['room-1'].camera).toBeUndefined()
  })

  it('throws for bad input (the program turns this into exit 1)', () => {
    const { dir, file } = setup()
    expect(() => run(['register', '--photo', 'room-1', '--correspondences', file], () => {})).toThrow(RegisterError)
    expect(() => run(['frobnicate'], () => {})).toThrow(RegisterError)
    expect(() => run(['register', '--site', dir, '--photo', 'nope', '--correspondences', file], () => {})).toThrow(
      /not in photos.json/
    )
  })
})
