// The observation ledger. `ledger.json` is an append-only list of observations. The accepted value of each item field
// is not stored: it is derived by replaying the ledger in order against the rules below. Values and sigmas are in the
// site's units. Nothing here knows a source by name: the manifest's `sources` list gives the rank (highest first) and
// its `photoSources` list says which tags are read off a photo.
//
// Rules, for one observation against the accepted value of the same item field:
//   no accepted value   accepted when sigma <= newItemMaxSigma, else rejected
//   agrees              |difference| <= 3 sqrt(sA² + sB²): supporting. Both photo sources: the accepted value becomes
//                       the inverse-variance mean and the sigma drops
//   disagrees           the source ranks at or above the accepted value's source: it replaces the accepted value.
//                       Else a conflict opens and the accepted value stays
//   resolves <id>       a person's decision on an open conflict: it closes that conflict and sets the accepted value
// The engine never calls an outside system. `listConflicts` lists; the caller opens the decisions.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { project, type CameraPose, type ImageSize } from './camera.js'
import { SiteError } from './errors.js'
import { toInternal } from './frame.js'
import type { Site } from './site.js'

/** A problem in a ledger record or in the rules applied to it. */
export class LedgerError extends SiteError {
  constructor(message: string) {
    super(message)
    this.name = 'LedgerError'
  }
}

/** A number, or a list of numbers (a position or a size), in the site's units. */
export type Value = number | number[]
export type ObservationState = 'accepted' | 'supporting' | 'conflict' | 'rejected'
export type ObservationMethod = 'tape' | 'ray' | 'ray-surface' | 'image-space' | 'voice' | 'import'

const STATES: ObservationState[] = ['accepted', 'supporting', 'conflict', 'rejected']
const METHODS: ObservationMethod[] = ['tape', 'ray', 'ray-surface', 'image-space', 'voice', 'import']
const DATE = /^\d{4}-\d{2}-\d{2}/
const ID = /^(\d{4}-\d{2}-\d{2})-(\d+)$/

/** One record of `ledger.json`. */
export interface Observation {
  /** `<date>-<running number>`. */
  id: string
  /** An anchor id or an object id. */
  item: string
  field: string
  /** Null for an image-space record. */
  value: Value | null
  source: string
  /** One standard deviation. Null only when there is no value. */
  sigma: number | null
  photo: string | null
  by: string
  date: string
  state: ObservationState
  /** The person's words, verbatim, for a voice record. */
  note?: string
  method: ObservationMethod
  /** The id of the open conflict that this record decides. */
  resolves?: string
}

/** What a caller gives `observe add`. The engine fills the id, the state and (when absent) the date. */
export type ObservationInput = Omit<Observation, 'id' | 'state' | 'date'> & {
  id?: string
  date?: string
  /** Only `rejected` is taken from the caller (a person discarding a record). The engine decides every other state. */
  state?: 'rejected'
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function parseValue(where: string, v: unknown): Value | null {
  if (v === null) return null
  if (isNum(v)) return v
  if (Array.isArray(v) && v.length > 0 && v.every(isNum)) return [...v]
  throw new LedgerError(`${where}: value must be a number, a list of numbers or null`)
}

function text(where: string, name: string, v: unknown): string {
  if (typeof v !== 'string' || v.trim() === '') throw new LedgerError(`${where}: ${name} must be non-empty text`)
  return v
}

interface Parsed {
  record: Omit<Observation, 'id' | 'state' | 'date'>
  id?: string
  date?: string
  state?: string
}

function parseFields(raw: unknown, where: string, tags: readonly string[]): Parsed {
  if (!isObject(raw)) throw new LedgerError(`${where}: must be an object`)
  const item = text(where, 'item', raw.item)
  const field = text(where, 'field', raw.field)
  const value = parseValue(where, raw.value)
  const source = text(where, 'source', raw.source)
  if (!tags.includes(source)) throw new LedgerError(`${where}: source "${source}" is not in site.json sources`)
  const by = text(where, 'by', raw.by)
  if (!METHODS.includes(raw.method as ObservationMethod)) {
    throw new LedgerError(`${where}: method must be one of ${METHODS.join(', ')}`)
  }
  const method = raw.method as ObservationMethod
  if (value === null && method !== 'image-space') {
    throw new LedgerError(`${where}: a record without a value needs method "image-space"`)
  }
  if (value !== null && method === 'image-space') {
    throw new LedgerError(`${where}: method "image-space" has no value`)
  }
  let sigma: number | null = null
  if (raw.sigma !== null && raw.sigma !== undefined) {
    if (!isNum(raw.sigma) || raw.sigma <= 0) throw new LedgerError(`${where}: sigma must be a number above 0`)
    sigma = raw.sigma
  } else if (value !== null) {
    throw new LedgerError(`${where}: sigma must be a number above 0`)
  }
  const photo = raw.photo === null || raw.photo === undefined ? null : text(where, 'photo', raw.photo)
  if (raw.note !== undefined && typeof raw.note !== 'string') throw new LedgerError(`${where}: note must be text`)
  if (raw.resolves !== undefined) {
    text(where, 'resolves', raw.resolves)
    if (value === null) throw new LedgerError(`${where}: a record that resolves a conflict needs a value`)
  }
  if (raw.date !== undefined && (typeof raw.date !== 'string' || !DATE.test(raw.date))) {
    throw new LedgerError(`${where}: date must start with YYYY-MM-DD`)
  }
  if (raw.id !== undefined && (typeof raw.id !== 'string' || !ID.test(raw.id))) {
    throw new LedgerError(`${where}: id must be <date>-<running number>`)
  }
  return {
    record: {
      item,
      field,
      value,
      source,
      sigma,
      photo,
      by,
      method,
      ...(raw.note !== undefined ? { note: raw.note as string } : {}),
      ...(raw.resolves !== undefined ? { resolves: raw.resolves as string } : {})
    },
    id: raw.id as string | undefined,
    date: raw.date as string | undefined,
    state: raw.state as string | undefined
  }
}

/** Read `ledger.json`. `undefined` (no file) is an empty ledger. */
export function parseLedger(raw: unknown, tags: readonly string[]): Observation[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) throw new LedgerError('ledger.json: must be a list')
  const ids = new Set<string>()
  return raw.map((r, i) => {
    const where = `ledger.json[${i}]`
    const p = parseFields(r, where, tags)
    if (p.id === undefined) throw new LedgerError(`${where}: id is missing`)
    if (ids.has(p.id)) throw new LedgerError(`${where}: id "${p.id}" is not unique`)
    ids.add(p.id)
    if (p.date === undefined) throw new LedgerError(`${where}: date is missing`)
    if (!STATES.includes(p.state as ObservationState)) {
      throw new LedgerError(`${where}: state must be one of ${STATES.join(', ')}`)
    }
    return { id: p.id, ...p.record, date: p.date, state: p.state as ObservationState }
  })
}

// ---- the pure rules -------------------------------------------------------------------------------------------------

/** Distance between two values of the same size. */
export function difference(a: Value, b: Value): number {
  const x = Array.isArray(a) ? a : [a]
  const y = Array.isArray(b) ? b : [b]
  if (x.length !== y.length) throw new LedgerError(`values of size ${x.length} and ${y.length} cannot be compared`)
  return Math.hypot(...x.map((v, i) => v - y[i]!))
}

/** `|a - b| <= 3 sqrt(sigmaA² + sigmaB²)`. */
export function agrees(a: Value, sigmaA: number, b: Value, sigmaB: number): boolean {
  return difference(a, b) <= 3 * Math.sqrt(sigmaA * sigmaA + sigmaB * sigmaB) * (1 + 1e-12)
}

/** The inverse-variance mean of two values, and its sigma. */
export function combine(
  a: { value: Value; sigma: number },
  b: { value: Value; sigma: number }
): { value: Value; sigma: number } {
  const wa = 1 / (a.sigma * a.sigma)
  const wb = 1 / (b.sigma * b.sigma)
  const sigma = 1 / Math.sqrt(wa + wb)
  if (!Array.isArray(a.value) && !Array.isArray(b.value)) {
    return { value: (wa * a.value + wb * b.value) / (wa + wb), sigma }
  }
  const x = Array.isArray(a.value) ? a.value : [a.value]
  const y = Array.isArray(b.value) ? b.value : [b.value]
  if (x.length !== y.length) throw new LedgerError(`values of size ${x.length} and ${y.length} cannot be combined`)
  return { value: x.map((v, i) => (wa * v + wb * y[i]!) / (wa + wb)), sigma }
}

/** Does source `a` rank at or above source `b`? `sources` is the manifest list, highest rank first. */
export function rankAtOrAbove(sources: readonly string[], a: string, b: string): boolean {
  const ia = sources.indexOf(a)
  const ib = sources.indexOf(b)
  if (ia < 0) throw new LedgerError(`source "${a}" is not in the manifest's sources`)
  if (ib < 0) throw new LedgerError(`source "${b}" is not in the manifest's sources`)
  return ia <= ib
}

export interface LedgerRules {
  /** The manifest's source tags, highest rank first. */
  sources: string[]
  /** The tags whose agreeing observations combine. */
  photoSources: string[]
  /** In the site's units. */
  newItemMaxSigma: number
}

/** The rules of a site, from its manifest. The default sigma limit for a new item is 500 mm. */
export function ledgerRules(site: Site): LedgerRules {
  const m = site.manifest
  return {
    sources: m.sources.map((s) => s.tag),
    photoSources: m.photoSources ?? [],
    newItemMaxSigma: (m.newItemMaxSigma ?? m.units === 'mm') ? 500 : 0.5
  }
}

/** The accepted value of one item field, and the records that built it. */
export interface Accepted {
  value: Value
  sigma: number
  source: string
  /** The record that set the value. */
  id: string
  photo: string | null
  /** Records that agreed with it. */
  supportedBy: string[]
}

export type Outcome = 'accepted' | 'supporting' | 'replaced' | 'conflict' | 'rejected' | 'resolved' | 'image-space'

export interface Decision {
  outcome: Outcome
  /** The state to write in the record. */
  state: ObservationState
  /** The accepted value after this record. */
  accepted: Accepted | undefined
}

const size = (v: Value): number => (Array.isArray(v) ? v.length : 1)

function acceptedFrom(o: Observation): Accepted {
  return { value: o.value!, sigma: o.sigma!, source: o.source, id: o.id, photo: o.photo, supportedBy: [] }
}

/** Compare one observation with the accepted value of its item field. Pure: it changes nothing. */
export function decide(rules: LedgerRules, accepted: Accepted | undefined, obs: Observation): Decision {
  if (obs.state === 'rejected') return { outcome: 'rejected', state: 'rejected', accepted }
  // An image-space record is drawn in a photo's pixels. It never becomes accepted state.
  if (obs.value === null || obs.sigma === null) return { outcome: 'image-space', state: 'supporting', accepted }
  if (!accepted) {
    return obs.sigma <= rules.newItemMaxSigma
      ? { outcome: 'accepted', state: 'accepted', accepted: acceptedFrom(obs) }
      : { outcome: 'rejected', state: 'rejected', accepted }
  }
  if (size(obs.value) !== size(accepted.value)) {
    throw new LedgerError(
      `${obs.id}: value has size ${size(obs.value)}, the accepted value of ${obs.item} ${obs.field} has size ${size(accepted.value)}`
    )
  }
  if (agrees(accepted.value, accepted.sigma, obs.value, obs.sigma)) {
    const both = rules.photoSources.includes(accepted.source) && rules.photoSources.includes(obs.source)
    const next: Accepted = { ...accepted, supportedBy: [...accepted.supportedBy, obs.id] }
    if (both) Object.assign(next, combine(accepted, { value: obs.value, sigma: obs.sigma }))
    return { outcome: 'supporting', state: 'supporting', accepted: next }
  }
  if (rankAtOrAbove(rules.sources, obs.source, accepted.source)) {
    return { outcome: 'replaced', state: 'accepted', accepted: acceptedFrom(obs) }
  }
  return { outcome: 'conflict', state: 'conflict', accepted }
}

// ---- replay ---------------------------------------------------------------------------------------------------------

interface FieldState {
  item: string
  field: string
  accepted: Accepted | undefined
  conflicts: Observation[]
}

/** The state that the ledger's records give when applied in order. */
export class LedgerState {
  private readonly fields = new Map<string, FieldState>()
  /** Every conflict ever opened, in ledger order. */
  private readonly opened: Observation[] = []
  readonly rules: LedgerRules
  constructor(rules: LedgerRules) {
    this.rules = rules
  }

  private slot(item: string, field: string): FieldState {
    const key = JSON.stringify([item, field])
    let f = this.fields.get(key)
    if (!f) {
      f = { item, field, accepted: undefined, conflicts: [] }
      this.fields.set(key, f)
    }
    return f
  }

  /** Apply one record. The state that the record carries is history: `rejected` is kept, every other state is recomputed. */
  apply(obs: Observation): Decision {
    const f = this.slot(obs.item, obs.field)
    if (obs.resolves !== undefined && obs.state !== 'rejected') {
      const at = f.conflicts.findIndex((c) => c.id === obs.resolves)
      if (at < 0) {
        throw new LedgerError(
          `${obs.id}: resolves "${obs.resolves}", which is not an open conflict of ${obs.item} ${obs.field}`
        )
      }
      if (obs.value === null || obs.sigma === null) throw new LedgerError(`${obs.id}: a resolution needs a value`)
      if (f.accepted && size(obs.value) !== size(f.accepted.value)) {
        throw new LedgerError(
          `${obs.id}: value has size ${size(obs.value)}, the accepted value has size ${size(f.accepted.value)}`
        )
      }
      f.conflicts.splice(at, 1)
      f.accepted = acceptedFrom(obs)
      return { outcome: 'resolved', state: 'accepted', accepted: f.accepted }
    }
    const d = decide(this.rules, f.accepted, obs)
    f.accepted = d.accepted
    if (d.outcome === 'conflict') {
      f.conflicts.push(obs)
      this.opened.push(obs)
    }
    return d
  }

  accepted(item: string, field: string): Accepted | undefined {
    return this.fields.get(JSON.stringify([item, field]))?.accepted
  }

  /** Every item field that has an accepted value. */
  acceptedValues(): { item: string; field: string; accepted: Accepted }[] {
    return [...this.fields.values()].flatMap((f) =>
      f.accepted ? [{ item: f.item, field: f.field, accepted: f.accepted }] : []
    )
  }

  /** The open conflicts, in ledger order. */
  openConflicts(): Observation[] {
    const open = new Set([...this.fields.values()].flatMap((f) => f.conflicts))
    return this.opened.filter((o) => open.has(o))
  }
}

export function replay(rules: LedgerRules, records: readonly Observation[]): LedgerState {
  const state = new LedgerState(rules)
  for (const r of records) state.apply(r)
  return state
}

/** The ledger of a loaded site, replayed. */
export function ledgerState(site: Site): LedgerState {
  return replay(ledgerRules(site), site.ledger)
}

// ---- append ---------------------------------------------------------------------------------------------------------

export interface AppendResult {
  record: Observation
  outcome: Outcome
  /** The accepted value of the item field after the record. Undefined when there is none. */
  accepted: Accepted | undefined
}

function nextId(ledger: readonly Observation[], date: string): string {
  const day = date.slice(0, 10)
  let max = 0
  for (const o of ledger) {
    const m = ID.exec(o.id)
    if (m && m[1] === day) max = Math.max(max, Number(m[2]))
  }
  return `${day}-${max + 1}`
}

/** `text` with one more record at the end of its list. Every earlier byte stays as it is. */
function withAppended(text: string, record: Observation): string {
  const body = JSON.stringify(record, null, 2)
    .split('\n')
    .map((l) => '  ' + l)
    .join('\n')
  const trimmed = text.trimEnd()
  if (!trimmed.endsWith(']')) throw new LedgerError('ledger.json: must be a list')
  const head = trimmed.slice(0, -1).trimEnd()
  return head.endsWith('[') ? `${head}\n${body}\n]\n` : `${head},\n${body}\n]\n`
}

/**
 * Add one observation to `ledger.json`. The engine computes the id, the state and (when absent) the date, checks the
 * record against the accepted value, and appends it. A record that fails a check is not written. The `site` object
 * does not change: load the site again to read the new ledger.
 */
export function appendObservation(site: Site, input: ObservationInput, opts: { now?: Date } = {}): AppendResult {
  const tags = site.manifest.sources.map((s) => s.tag)
  const parsed = parseFields(input, 'observation', tags)
  if (parsed.state !== undefined && parsed.state !== 'rejected') {
    throw new LedgerError('observation: the engine decides the state; only "rejected" may be given')
  }
  const date = parsed.date ?? (opts.now ?? new Date()).toISOString().slice(0, 10)
  const id = parsed.id ?? nextId(site.ledger, date)
  if (site.ledger.some((o) => o.id === id)) throw new LedgerError(`observation: id "${id}" is already in the ledger`)
  const state = ledgerState(site)
  const draft: Observation = {
    id,
    ...parsed.record,
    date,
    state: parsed.state === 'rejected' ? 'rejected' : 'accepted'
  }
  const decision = state.apply(draft)
  const record: Observation = { ...draft, state: decision.state }

  const path = join(site.dir, 'ledger.json')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '[]\n'
  writeFileSync(path, withAppended(text, record))
  return { record, outcome: decision.outcome, accepted: decision.accepted }
}

// ---- conflicts ------------------------------------------------------------------------------------------------------

export interface ConflictReport {
  /** The id of the record that opened the conflict. A decision names it in `resolves`. */
  id: string
  item: string
  field: string
  accepted: { id: string; value: Value; sigma: number; source: string; photo: string | null }
  observed: {
    id: string
    value: Value
    sigma: number
    source: string
    photo: string | null
    by: string
    date: string
    note?: string
  }
  /** Distance between the two values, in the site's units. */
  difference: number
  /**
   * Both values as pixels of a photo, when the field is a position and the photo has a registered camera. `null`
   * means that point is at or behind the camera.
   */
  projected?: { photo: string; accepted: [number, number] | null; observed: [number, number] | null }
}

export function cameraPose(site: Site, photoId: string): { pose: CameraPose; size: ImageSize } | undefined {
  const photo = site.photos[photoId]
  const c = photo?.camera as Record<string, unknown> | undefined
  if (!photo || !c) return undefined
  const num = ['yawDeg', 'pitchDeg', 'rollDeg', 'focalPx', 'k1'].every((k) => isNum(c[k]))
  const pos = c.position
  if (!num || !Array.isArray(pos) || pos.length !== 3 || !pos.every(isNum)) return undefined
  const deg = Math.PI / 180
  return {
    pose: {
      position: toInternal(site.frame, pos),
      yaw: (c.yawDeg as number) * deg,
      pitch: (c.pitchDeg as number) * deg,
      roll: (c.rollDeg as number) * deg,
      focalPx: c.focalPx as number,
      k1: c.k1 as number
    },
    size: { widthPx: photo.sizePx[0], heightPx: photo.sizePx[1] }
  }
}

/**
 * The open conflicts. For each: the item, both values with sources and sigmas, and, when the value is a position and
 * a registered camera exists for the photo (the record's photo, else the accepted value's), both projected pixels. The
 * caller draws them on the photo.
 */
export function listConflicts(site: Site): ConflictReport[] {
  const state = ledgerState(site)
  const reports: ConflictReport[] = []
  for (const c of state.openConflicts()) {
    const acc = state.accepted(c.item, c.field)
    if (!acc) continue
    const report: ConflictReport = {
      id: c.id,
      item: c.item,
      field: c.field,
      accepted: { id: acc.id, value: acc.value, sigma: acc.sigma, source: acc.source, photo: acc.photo },
      observed: {
        id: c.id,
        value: c.value!,
        sigma: c.sigma!,
        source: c.source,
        photo: c.photo,
        by: c.by,
        date: c.date,
        ...(c.note !== undefined ? { note: c.note } : {})
      },
      difference: difference(acc.value, c.value!)
    }
    const photoId = c.photo ?? acc.photo
    const cam = photoId === null ? undefined : cameraPose(site, photoId)
    const isPosition =
      Array.isArray(acc.value) && acc.value.length === 3 && Array.isArray(c.value) && c.value.length === 3
    if (photoId !== null && cam && isPosition) {
      const px = (v: Value): [number, number] | null =>
        project(cam.pose, cam.size, toInternal(site.frame, v as number[])).pixel ?? null
      report.projected = { photo: photoId, accepted: px(acc.value), observed: px(c.value!) }
    }
    reports.push(report)
  }
  return reports
}
