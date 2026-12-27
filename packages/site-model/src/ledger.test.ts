import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  agrees,
  appendObservation,
  combine,
  decide,
  difference,
  ledgerRules,
  ledgerState,
  LedgerError,
  listConflicts,
  rankAtOrAbove,
  type LedgerRules,
  type ObservationInput
} from './ledger.js'
import { loadSite, SiteError } from './site.js'
import {
  pixelOf,
  ROOM_ANCHORS,
  ROOM_CAMERA,
  roomToSite,
  writeRoomSite,
  Y_UP_METRES,
  Z_UP_MM,
  IMAGE
} from './testing/synthetic-site.js'

const rules = (sources: string[], photoSources: string[] = ['shot'], newItemMaxSigma = 0.5): LedgerRules => ({
  sources,
  photoSources,
  newItemMaxSigma
})

const ORDER_A = ['tape', 'spoken', 'plan', 'shot', 'guess']
const ORDER_B = ['shot', 'plan', 'spoken', 'tape', 'guess']

function manifestFor(order: string[]): Record<string, unknown> {
  return {
    sources: order.map((tag) => ({ tag, meaning: `the ${tag} source` })),
    photoSources: ['shot']
  }
}

let counter = 0
function room(order: string[] = ORDER_A, extra: Record<string, unknown> = {}, variant = Y_UP_METRES): string {
  const dir = mkdtempSync(join(tmpdir(), 'site-model-ledger-'))
  writeRoomSite(dir, variant, { manifest: { ...manifestFor(order), anchorSources: [order[0]!] }, ...extra })
  writeFileSync(join(dir, 'ledger.json'), '[]\n')
  return dir
}

function obs(over: Partial<ObservationInput>): ObservationInput & { date: string } {
  counter++
  return {
    item: 'wall-a',
    field: 'position',
    value: [1, 2, 0],
    source: 'tape',
    sigma: 0.01,
    photo: null,
    by: 'script',
    date: '2026-01-02',
    method: 'import',
    ...over
  }
}

const add = (dir: string, input: ObservationInput) => appendObservation(loadSite(dir), input)

describe('pure rules', () => {
  it('difference is the Euclidean distance of two values', () => {
    expect(difference(3, 5)).toBe(2)
    expect(difference([0, 0, 0], [3, 4, 0])).toBe(5)
  })

  it('agrees at exactly 3 sqrt(sA² + sB²) and disagrees just above', () => {
    const limit = 3 * Math.sqrt(0.1 ** 2 + 0.2 ** 2)
    expect(agrees(0, 0.1, limit, 0.2)).toBe(true)
    expect(agrees(0, 0.1, limit + 1e-6, 0.2)).toBe(false)
    expect(agrees([0, 0, 0], 0.1, [limit, 0, 0], 0.2)).toBe(true)
  })

  it('combines by inverse variance, for numbers and vectors', () => {
    // 1/σ²: 1 and 4 → weights 0.2 and 0.8; σ = 1/sqrt(1 + 1/0.25)
    const c = combine({ value: 10, sigma: 1 }, { value: 12, sigma: 0.5 })
    expect(c.value).toBeCloseTo(10 * 0.2 + 12 * 0.8, 12)
    expect(c.sigma).toBeCloseTo(1 / Math.sqrt(1 + 4), 12)
    const v = combine({ value: [0, 10], sigma: 1 }, { value: [1, 12], sigma: 1 })
    expect(v.value).toEqual([0.5, 11])
    expect(v.sigma).toBeCloseTo(Math.SQRT1_2, 12)
  })

  it('ranks by list order, and a source ranks at or above itself', () => {
    expect(rankAtOrAbove(ORDER_A, 'tape', 'shot')).toBe(true)
    expect(rankAtOrAbove(ORDER_A, 'shot', 'shot')).toBe(true)
    expect(rankAtOrAbove(ORDER_A, 'shot', 'tape')).toBe(false)
    expect(() => rankAtOrAbove(ORDER_A, 'nope', 'tape')).toThrow(LedgerError)
  })

  it('decide: a new item is accepted only at or under newItemMaxSigma', () => {
    const r = rules(ORDER_A)
    const ok = decide(r, undefined, { ...obs({ sigma: 0.5 }), id: 'x-1', state: 'accepted' })
    expect(ok.outcome).toBe('accepted')
    const bad = decide(r, undefined, { ...obs({ sigma: 0.51 }), id: 'x-2', state: 'accepted' })
    expect(bad.outcome).toBe('rejected')
    expect(bad.accepted).toBeUndefined()
  })
})

describe('ledger rules on a site', () => {
  it('a new item is accepted, an agreeing one is supporting and leaves the value alone', () => {
    const dir = room()
    expect(add(dir, obs({ value: [1, 2, 0] })).outcome).toBe('accepted')
    const r = add(dir, obs({ value: [1.02, 2, 0], source: 'plan', sigma: 0.05 }))
    expect(r.outcome).toBe('supporting')
    expect(r.record.state).toBe('supporting')
    expect(ledgerState(loadSite(dir)).accepted('wall-a', 'position')!.value).toEqual([1, 2, 0])
  })

  it('a disagreeing observation of lower rank opens a conflict and leaves the accepted value', () => {
    const dir = room()
    add(dir, obs({ value: [1, 2, 0] }))
    const r = add(dir, obs({ value: [3, 2, 0], source: 'shot', sigma: 0.1, photo: 'room-1' }))
    expect(r.outcome).toBe('conflict')
    const site = loadSite(dir)
    expect(ledgerState(site).accepted('wall-a', 'position')!.value).toEqual([1, 2, 0])
    expect(listConflicts(site)).toHaveLength(1)
  })

  it('a disagreeing observation at or above the rank replaces the value', () => {
    const dir = room()
    add(dir, obs({ value: [1, 2, 0], source: 'shot', sigma: 0.1 }))
    const higher = add(dir, obs({ value: [3, 2, 0], source: 'tape' }))
    expect(higher.outcome).toBe('replaced')
    expect(higher.record.state).toBe('accepted')
    const same = add(dir, obs({ value: [5, 2, 0], source: 'tape' }))
    expect(same.outcome).toBe('replaced')
    const a = ledgerState(loadSite(dir)).accepted('wall-a', 'position')!
    expect(a.value).toEqual([5, 2, 0])
    expect(a.source).toBe('tape')
  })

  it('agreeing photo observations combine by inverse variance and the sigma drops', () => {
    const dir = room()
    add(dir, obs({ value: 1.0, field: 'height', source: 'shot', sigma: 0.4 }))
    const r = add(dir, obs({ value: 1.2, field: 'height', source: 'shot', sigma: 0.2 }))
    expect(r.outcome).toBe('supporting')
    const a = ledgerState(loadSite(dir)).accepted('wall-a', 'height')!
    // weights 1/0.16 = 6.25 and 1/0.04 = 25
    expect(a.value).toBeCloseTo((6.25 * 1.0 + 25 * 1.2) / 31.25, 9)
    expect(a.sigma).toBeCloseTo(1 / Math.sqrt(31.25), 9)
    expect(a.sigma).toBeLessThan(0.2)
  })

  it('a photo observation never changes a value whose source ranks above photo', () => {
    const dir = room()
    add(dir, obs({ value: [1, 2, 0], source: 'plan', sigma: 0.1 }))
    const near = add(dir, obs({ value: [1.01, 2, 0], source: 'shot', sigma: 0.1 }))
    expect(near.outcome).toBe('supporting')
    const far = add(dir, obs({ value: [4, 2, 0], source: 'shot', sigma: 0.1 }))
    expect(far.outcome).toBe('conflict')
    const a = ledgerState(loadSite(dir)).accepted('wall-a', 'position')!
    expect(a.value).toEqual([1, 2, 0])
    expect(a.sigma).toBe(0.1)
  })

  it('which sources combine comes from the manifest photoSources', () => {
    const dir = room(ORDER_A, {
      manifest: { ...manifestFor(ORDER_A), photoSources: ['plan'], anchorSources: ['tape'] }
    })
    add(dir, obs({ value: 1.0, field: 'height', source: 'plan', sigma: 0.4 }))
    add(dir, obs({ value: 1.2, field: 'height', source: 'plan', sigma: 0.4 }))
    expect(ledgerState(loadSite(dir)).accepted('wall-a', 'height')!.value).toBeCloseTo(1.1, 9)
    const other = room()
    add(other, obs({ value: 1.0, field: 'height', source: 'plan', sigma: 0.4 }))
    add(other, obs({ value: 1.2, field: 'height', source: 'plan', sigma: 0.4 }))
    expect(ledgerState(loadSite(other)).accepted('wall-a', 'height')!.value).toBe(1.0)
  })

  it('the rank comes from the manifest: the same observations give different outcomes', () => {
    const run = (order: string[]): string[] => {
      const dir = room(order)
      return [
        add(dir, obs({ value: [1, 2, 0], source: 'plan', sigma: 0.05 })).outcome,
        add(dir, obs({ value: [3, 2, 0], source: 'shot', sigma: 0.05 })).outcome,
        add(dir, obs({ value: [5, 2, 0], source: 'spoken', sigma: 0.3 })).outcome,
        add(dir, obs({ value: [7, 2, 0], source: 'tape', sigma: 0.01 })).outcome
      ]
    }
    // A: tape > spoken > plan > shot. The shot ranks below the plan; the spoken statement replaces; tape replaces.
    expect(run(ORDER_A)).toEqual(['accepted', 'conflict', 'replaced', 'replaced'])
    // B: shot > plan > spoken > tape. The shot replaces the plan; spoken is below the shot (conflict); tape is lowest.
    expect(run(ORDER_B)).toEqual(['accepted', 'replaced', 'conflict', 'conflict'])
  })

  it('a spoken statement replaces a photo value and conflicts with a tape value (farm-like order)', () => {
    const dir = room()
    add(dir, obs({ item: 'a', value: [1, 2, 0], source: 'shot', sigma: 0.1 }))
    expect(add(dir, obs({ item: 'a', value: [2, 2, 0], source: 'spoken', sigma: 0.3, method: 'voice' })).outcome).toBe(
      'replaced'
    )
    add(dir, obs({ item: 'b', value: [1, 2, 0], source: 'tape' }))
    expect(add(dir, obs({ item: 'b', value: [2, 2, 0], source: 'spoken', sigma: 0.3, method: 'voice' })).outcome).toBe(
      'conflict'
    )
  })

  it('works in a Z-up millimetre site: the default newItemMaxSigma is 500 mm', () => {
    const dir = room(ORDER_A, {}, Z_UP_MM)
    expect(add(dir, obs({ value: [1000, 2000, 0], sigma: 500 })).outcome).toBe('accepted')
    expect(add(dir, obs({ item: 'b', value: [1000, 2000, 0], sigma: 501 })).outcome).toBe('rejected')
  })

  it('an image-space record has no value, is kept, and never becomes the accepted value', () => {
    const dir = room()
    const r = add(dir, obs({ value: null, sigma: null, method: 'image-space', photo: 'room-1', source: 'shot' }))
    expect(r.record.value).toBeNull()
    const site = loadSite(dir)
    expect(site.ledger).toHaveLength(1)
    expect(ledgerState(site).accepted('wall-a', 'position')).toBeUndefined()
  })

  it('a rejected record in the file is kept and changes nothing', () => {
    const dir = room()
    add(dir, obs({ value: [1, 2, 0], source: 'plan', sigma: 0.05 }))
    const r = add(dir, obs({ value: [9, 2, 0], source: 'tape', state: 'rejected', note: 'wrong photo' }))
    expect(r.outcome).toBe('rejected')
    expect(ledgerState(loadSite(dir)).accepted('wall-a', 'position')!.value).toEqual([1, 2, 0])
  })
})

describe('append-only and resolution', () => {
  it('observe add keeps every earlier byte of ledger.json', () => {
    const dir = room()
    add(dir, obs({ value: [1, 2, 0] }))
    add(dir, obs({ value: [3, 2, 0], source: 'shot', sigma: 0.1 }))
    const before = readFileSync(join(dir, 'ledger.json'), 'utf8')
    add(dir, obs({ item: 'other', value: [3, 2, 0] }))
    const after = readFileSync(join(dir, 'ledger.json'), 'utf8')
    expect(after.startsWith(before.trimEnd().slice(0, -1).trimEnd())).toBe(true)
    expect(JSON.parse(after)).toHaveLength(3)
    expect(JSON.parse(after).slice(0, 2)).toEqual(JSON.parse(before))
  })

  it('appends to a ledger written in another layout without changing it', () => {
    const dir = room()
    const compact =
      '[{"id":"2026-01-02-1","item":"k","field":"position","value":[0,0,0],"source":"tape","sigma":0.01,"photo":null,"by":"script","date":"2026-01-02","state":"accepted","method":"import"}]'
    writeFileSync(join(dir, 'ledger.json'), compact)
    add(dir, obs({ item: 'k', value: [0.01, 0, 0] }))
    const after = readFileSync(join(dir, 'ledger.json'), 'utf8')
    expect(after.startsWith(compact.slice(0, -1))).toBe(true)
    expect(JSON.parse(after)).toHaveLength(2)
  })

  it('ids are <date>-<running number>, per date', () => {
    const dir = room()
    expect(add(dir, obs({})).record.id).toBe('2026-01-02-1')
    expect(add(dir, obs({ item: 'b' })).record.id).toBe('2026-01-02-2')
    expect(add(dir, obs({ item: 'c', date: '2026-01-03' })).record.id).toBe('2026-01-03-1')
  })

  it('a resolution adds one observation, closes the conflict and keeps the old records', () => {
    const dir = room()
    add(dir, obs({ value: [1, 2, 0] }))
    const c = add(dir, obs({ value: [3, 2, 0], source: 'shot', sigma: 0.1 }))
    expect(c.outcome).toBe('conflict')
    const before = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'))
    const r = add(
      dir,
      obs({
        value: [3, 2, 0],
        source: 'shot',
        sigma: 0.1,
        by: 'Alex',
        resolves: c.record.id,
        note: 'the photo is right'
      })
    )
    expect(r.outcome).toBe('resolved')
    const site = loadSite(dir)
    expect(site.ledger).toHaveLength(3)
    expect(site.ledger.slice(0, 2)).toEqual(before)
    expect(listConflicts(site)).toHaveLength(0)
    expect(ledgerState(site).accepted('wall-a', 'position')!.value).toEqual([3, 2, 0])
  })

  it('a resolution must name an open conflict of the same item and field', () => {
    const dir = room()
    const first = add(dir, obs({ value: [1, 2, 0] }))
    expect(() => add(dir, obs({ resolves: first.record.id, value: [2, 2, 0] }))).toThrow(/open conflict/)
    expect(() => add(dir, obs({ resolves: 'nope-1', value: [2, 2, 0] }))).toThrow(/open conflict/)
  })

  it('refuses a bad record and writes nothing', () => {
    const dir = room()
    const before = readFileSync(join(dir, 'ledger.json'), 'utf8')
    const bad: [Partial<ObservationInput>, RegExp][] = [
      [{ source: 'laser' }, /source "laser"/],
      [{ sigma: 0 }, /sigma/],
      [{ value: null }, /image-space/],
      [{ value: [1, 2, 0], method: 'image-space' }, /image-space/],
      [{ value: 'x' as unknown as number }, /value/],
      [{ by: '' }, /by/],
      [{ method: 'magic' as unknown as 'tape' }, /method/],
      [{ date: 'yesterday' }, /date/],
      [{ item: '' }, /item/]
    ]
    for (const [over, re] of bad) expect(() => add(dir, obs(over))).toThrow(re)
    expect(readFileSync(join(dir, 'ledger.json'), 'utf8')).toBe(before)
  })

  it('refuses a value of another size than the accepted one', () => {
    const dir = room()
    add(dir, obs({ value: [1, 2, 0] }))
    expect(() => add(dir, obs({ value: 3 }))).toThrow(/size/)
  })
})

describe('loading the ledger', () => {
  it('loadSite reads ledger.json, and a missing file is an empty ledger', () => {
    const dir = room()
    expect(loadSite(dir).ledger).toEqual([])
    add(dir, obs({}))
    expect(loadSite(dir).ledger).toHaveLength(1)
    const bare = mkdtempSync(join(tmpdir(), 'site-model-ledger-'))
    writeRoomSite(bare, Y_UP_METRES)
    expect(loadSite(bare).ledger).toEqual([])
  })

  it('names ledger.json when a record is wrong', () => {
    const dir = room()
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify([{ id: 'x-1', item: 'a' }]))
    expect(() => loadSite(dir)).toThrow(SiteError)
    expect(() => loadSite(dir)).toThrow(/ledger\.json\[0\]/)
    writeFileSync(join(dir, 'ledger.json'), '{}')
    expect(() => loadSite(dir)).toThrow(/ledger\.json: must be a list/)
  })

  it('refuses a record whose source is not in the manifest', () => {
    const dir = room()
    add(dir, obs({}))
    const list = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'))
    list[0].source = 'laser'
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify(list))
    expect(() => loadSite(dir)).toThrow(/ledger\.json\[0\].*laser/)
  })

  it('refuses a photoSources tag that is not in sources', () => {
    const dir = room(ORDER_A, {
      manifest: { ...manifestFor(ORDER_A), photoSources: ['nope'], anchorSources: ['tape'] }
    })
    expect(() => loadSite(dir)).toThrow(/photoSources.*nope/)
  })

  it('ledgerRules reads the order, the photo tags and the default sigma limit from the manifest', () => {
    const dir = room(ORDER_B)
    const r = ledgerRules(loadSite(dir))
    expect(r.sources).toEqual(ORDER_B)
    expect(r.photoSources).toEqual(['shot'])
    expect(r.newItemMaxSigma).toBe(0.5)
    expect(ledgerRules(loadSite(room(ORDER_A, {}, Z_UP_MM))).newItemMaxSigma).toBe(500)
  })
})

describe('conflict listing', () => {
  it('lists the item, both values with sources and sigmas', () => {
    const dir = room()
    const first = add(dir, obs({ value: [1, 2, 0], sigma: 0.01 }))
    const second = add(dir, obs({ value: [3, 2, 0], source: 'shot', sigma: 0.1, note: 'read off the photo' }))
    const [c] = listConflicts(loadSite(dir))
    expect(c!.item).toBe('wall-a')
    expect(c!.field).toBe('position')
    expect(c!.id).toBe(second.record.id)
    expect(c!.accepted).toMatchObject({ value: [1, 2, 0], source: 'tape', sigma: 0.01, id: first.record.id })
    expect(c!.observed).toMatchObject({ value: [3, 2, 0], source: 'shot', sigma: 0.1 })
    expect(c!.difference).toBeCloseTo(2, 12)
    expect(c!.projected).toBeUndefined()
  })

  it('with a registered camera it gives both pixels', () => {
    const p1 = ROOM_ANCHORS.find((a) => a.id === 'door-bottom-left')!.p
    const p2: [number, number, number] = [p1[0] + 0.5, p1[1], p1[2]]
    const photos = {
      'room-1': {
        image: 'photos/room-1.jpg',
        sizePx: [IMAGE.widthPx, IMAGE.heightPx],
        exif: { make: 'Acme', model: 'RoomCam 7', focalEquiv: 26 },
        camera: {
          position: roomToSite(Y_UP_METRES, ROOM_CAMERA.position),
          yawDeg: ROOM_CAMERA.yawDeg,
          pitchDeg: ROOM_CAMERA.pitchDeg,
          rollDeg: ROOM_CAMERA.rollDeg,
          focalPx: ROOM_CAMERA.focalPx,
          k1: ROOM_CAMERA.k1
        }
      }
    }
    const dir = room(ORDER_A, { photos })
    add(dir, obs({ value: p1, sigma: 0.01 }))
    add(dir, obs({ value: p2, source: 'shot', sigma: 0.05, photo: 'room-1' }))
    const [c] = listConflicts(loadSite(dir))
    const want1 = pixelOf(ROOM_CAMERA, p1)
    const want2 = pixelOf(ROOM_CAMERA, p2)
    expect(c!.projected!.photo).toBe('room-1')
    expect(c!.projected!.accepted![0]).toBeCloseTo(want1[0], 3)
    expect(c!.projected!.accepted![1]).toBeCloseTo(want1[1], 3)
    expect(c!.projected!.observed![0]).toBeCloseTo(want2[0], 3)
    expect(c!.projected!.observed![1]).toBeCloseTo(want2[1], 3)
  })

  it('without a camera for the photo, it gives no projection', () => {
    const dir = room()
    add(dir, obs({ value: [1, 2, 0] }))
    add(dir, obs({ value: [3, 2, 0], source: 'shot', sigma: 0.1, photo: 'room-1' }))
    const [c] = listConflicts(loadSite(dir))
    expect(c!.projected).toBeUndefined()
  })
})
