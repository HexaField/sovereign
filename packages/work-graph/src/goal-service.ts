// GoalService — the goal-state feed's one writer (plan goal-state-feed.md §2, §3).
//
// Sovereign stores no intention text. A goal names the source that holds its intention, and a reader reads that
// source live. A person changes the intention by editing the source. The guard is structural:
//  1. The goal service never writes an intention source. It has no method that takes intention text.
//  2. A model reaches only `writeAssessment`. It appends a `GoalAssessment` record, which has no intention and no
//     drift verdict field, and the method refuses any key outside the model's text fields. The service, not the
//     model, sets the state snapshot and `basisHash` from the facts it reads. Records are append-only.
//  3. Every `GoalItem` write (`pin`, `unpin`, `setTargetConcepts`, `setDriftVerdict`) takes a `GoalActor` and
//     refuses anything but `{ source: 'person' }` before it reads or writes. The server builds that marker from a
//     person's route, never from a tool call. In Sovereign the person actor is Josh, so the person check is also
//     the check that only Josh confirms or dismisses drift.
// The script state is computed from the facts each time a goal is read. It is never stored.

import { randomUUID } from 'node:crypto'
import {
  GOAL_ANCHOR_KINDS,
  GOAL_SOURCE_KINDS,
  GOAL_DRIFT_VERDICT_LEVELS,
  ASSESSMENT_DEFAULT_LIMIT,
  ASSESSMENT_MAX_LIMIT,
  type AssessmentQuery,
  type GoalActor,
  type GoalAnchor,
  type GoalAssessment,
  type GoalBlocker,
  type GoalDrift,
  type GoalDriftVerdictLevel,
  type GoalItem,
  type GoalQuestion,
  type GoalSource,
  type GoalStatus,
  type GoalStore,
  type GoalView
} from '@sovereign/core'
import { computeGoalState, type GoalReadFacts } from './goal-state.js'

export class GoalError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'GoalError'
    this.status = status
  }
}

const bad = (message: string) => new GoalError(message, 400)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

export const STATE_LINE_MAX = 140
export const STATE_TEXT_MAX = 600

const ROOT_PREFIX = 'goal://stream/'

/** The id of the card a root work stream gets: `goal://stream/<encoded task id>`. It needs no stored item. */
export function rootGoalId(taskId: string): string {
  return `${ROOT_PREFIX}${encodeURIComponent(taskId)}`
}

/** The stream task id a derived goal id names; undefined for any other id. */
function rootTaskId(id: string): string | undefined {
  if (!id.startsWith(ROOT_PREFIX) || id.length === ROOT_PREFIX.length) return undefined
  try {
    return decodeURIComponent(id.slice(ROOT_PREFIX.length))
  } catch {
    return undefined
  }
}

export interface PinInput {
  anchor: GoalAnchor
  /** Where the intention lives. The service records the name of the source and never reads or writes it. */
  intentionSource: GoalSource
  /** The parent goal's id: a goal of the membrane, stored or a root goal. */
  parent?: string
  targetConcepts?: string[]
}

export interface GoalService {
  /** The membrane's goal cards: every root work stream of the graph, and every stored item. State is computed now. */
  list(membrane: string, facts: GoalReadFacts): Promise<GoalView[]>
  get(id: string, membrane: string, facts: GoalReadFacts): Promise<GoalView | undefined>
  /** Person only. Pins a stream or a thread. A repeat anchor is 409; a parent that is not a goal of the membrane is 400. */
  pin(membrane: string, input: PinInput, actor: GoalActor): Promise<GoalItem>
  /** Person only. Removes the stored item. A root stream keeps its derived card. */
  unpin(id: string, actor: GoalActor): Promise<void>
  /** Person only. On a root goal it creates the stored item when there is none. */
  setTargetConcepts(id: string, membrane: string, concepts: string[], actor: GoalActor): Promise<GoalItem>
  /** Person only. `null` clears the verdict. The verdict keeps the basisHash of the assessment the person judged. */
  setDriftVerdict(
    id: string,
    membrane: string,
    level: GoalDriftVerdictLevel | null,
    actor: GoalActor
  ): Promise<GoalItem>
  /**
   * What a model may call. It appends one `GoalAssessment` record. The model sends only the text fields; the
   * service computes the goal's state from `facts` and sets `status`, the three progress numbers and `basisHash`
   * itself. Any other key is 400. A goal that is not a card of `membrane` in `facts` is 404.
   */
  writeAssessment(goalId: string, membrane: string, facts: GoalReadFacts, output: unknown): Promise<GoalAssessment>
  /**
   * The Goals timeline: the membrane's assessment records, newest first, each with the goal's title as it was when
   * the record was written. It needs no facts, so it also lists the records of a goal that was unpinned.
   * `limit` is a whole number from 1; it defaults to 50 and is cut to 200. `before` is an exclusive date cursor.
   */
  history(membrane: string, query?: AssessmentQuery): Promise<GoalAssessment[]>
}

/** The only part of the service a model-facing caller is handed. */
export type GoalAssessmentWriter = Pick<GoalService, 'writeAssessment'>

export interface GoalServiceDeps {
  store: GoalStore
  now?: () => number
  /**
   * Called with the membrane after a person's change to a goal item (pin, unpin, target concepts, drift verdict),
   * never after `writeAssessment`. The goal job listens to it. A throw is logged and does not fail the change.
   */
  changed?: (membrane: string) => void
}

function cleanSource(source: unknown): GoalSource {
  const s = source as Partial<GoalSource> | undefined
  if (!s || typeof s !== 'object' || !GOAL_SOURCE_KINDS.includes(s.kind as never))
    throw bad(`intentionSource.kind must be one of ${GOAL_SOURCE_KINDS.join(', ')}`)
  if (!isText(s.ref)) throw bad('intentionSource.ref is required')
  return { kind: s.kind!, ref: s.ref.trim() }
}

function cleanAnchor(anchor: unknown): GoalAnchor {
  const a = anchor as Partial<GoalAnchor> | undefined
  if (!a || typeof a !== 'object' || !GOAL_ANCHOR_KINDS.includes(a.kind as never))
    throw bad(`anchor.kind must be one of ${GOAL_ANCHOR_KINDS.join(', ')}`)
  if (!isText(a.ref)) throw bad('anchor.ref is required')
  return { kind: a.kind!, ref: a.ref.trim() }
}

// The keys a model may send. The service sets every other field of the record.
const ASSESSMENT_KEYS = ['stateLine', 'stateText', 'drift', 'openQuestions', 'blockers', 'confidence']

/** The trimmed refs of a list. A blank entry is no ref (a model writes "" for none) and is dropped; a non-text one is 400. */
function cleanStrings(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string')) throw bad(`${name} must be a list of text`)
  return v.map((s: string) => s.trim()).filter(Boolean)
}

function cleanDrift(raw: unknown): GoalDrift {
  const d = raw as Partial<GoalDrift> | null
  if (!d || typeof d !== 'object') throw bad('drift must be an object')
  const extra = Object.keys(d).filter((k) => !['level', 'text', 'evidence'].includes(k))
  if (extra.length) throw bad(`drift has unknown field ${extra[0]}`)
  // A model claims `possible` or `likely`. Only a person confirms or dismisses drift (`setDriftVerdict`).
  if (d.level !== 'none' && d.level !== 'possible' && d.level !== 'likely')
    throw bad('a model may write drift level none, possible or likely')
  if (typeof d.text !== 'string') throw bad('drift.text must be text')
  return { level: d.level, text: d.text, evidence: cleanStrings(d.evidence ?? [], 'drift.evidence') }
}

function cleanBlockers(raw: unknown): GoalBlocker[] {
  if (!Array.isArray(raw)) throw bad('blockers must be a list')
  return raw.map((b) => {
    if (!isText(b?.text)) throw bad('a blocker needs text')
    return { text: b.text.trim(), evidence: cleanStrings(b.evidence ?? [], 'blocker evidence') }
  })
}

function cleanQuestions(raw: unknown): GoalQuestion[] {
  if (!Array.isArray(raw)) throw bad('openQuestions must be a list')
  return raw.map((q) => {
    if (!isText(q?.text)) throw bad('a question needs text')
    return { text: q.text.trim(), ...(isText(q.decisionId) ? { decisionId: q.decisionId } : {}) }
  })
}

/** A card before its state is computed: a stored item, or a root stream with no item. */
interface Card {
  item: Omit<GoalItem, 'createdBy' | 'createdAt'> & Partial<Pick<GoalItem, 'createdBy' | 'createdAt'>>
  stored: boolean
}

export function createGoalService(deps: GoalServiceDeps): GoalService {
  const { store } = deps
  const now = deps.now ?? Date.now
  const iso = () => new Date(now()).toISOString()
  const changed = <T>(membrane: string, result: T): T => {
    try {
      deps.changed?.(membrane)
    } catch (err) {
      console.warn(`[goals] changed hook failed: ${(err as Error).message}`)
    }
    return result
  }

  // One write at a time: a read, check and write of one goal must not interleave with another.
  let tail: Promise<unknown> = Promise.resolve()
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn)
    tail = run.catch(() => undefined)
    return run
  }

  const person = (actor: GoalActor | undefined, what: string): string => {
    if (actor?.source !== 'person' || !isText(actor.person)) throw new GoalError(`Only a person can ${what}`, 403)
    return actor.person
  }
  const text = (v: unknown, name: string): string => {
    if (!isText(v)) throw bad(`${name} is required`)
    return v.trim()
  }
  const concepts = (v: unknown): string[] => {
    if (!Array.isArray(v)) throw bad('targetConcepts must be a list')
    return [...new Set(v.map((p) => text(p, 'targetConcepts entry')))]
  }
  /** The stored item of `membrane`, or a new one for a root goal; 404 for any other id. */
  const storedOrRoot = async (id: string, membrane: string, by: string): Promise<GoalItem | undefined> => {
    const stored = await store.getGoal(id)
    if (stored) {
      if (stored.membrane !== membrane) throw new GoalError(`no goal ${id}`, 404)
      return stored
    }
    const task = rootTaskId(id)
    if (task === undefined) throw new GoalError(`no goal ${id}`, 404)
    return {
      id,
      membrane,
      anchor: { kind: 'stream', ref: task },
      intentionSource: { kind: 'stream', ref: task },
      targetConcepts: [],
      createdBy: by,
      createdAt: iso()
    }
  }

  async function list(membrane: string, facts: GoalReadFacts): Promise<GoalView[]> {
    const m = text(membrane, 'membrane')
    const stored = await store.listGoals(m)
    const streams = facts.graph.workstreams.filter((s) => s.membrane === m && s.status !== 'archived')
    const known = new Set(facts.graph.workstreams.map((s) => s.id))
    const cards: Card[] = stored.map((item) => ({ item, stored: true }))
    for (const s of streams) {
      if (s.parentId && known.has(s.parentId)) continue // only a root stream gets a card of its own
      const id = rootGoalId(s.id)
      if (stored.some((g) => g.id === id || (g.anchor.kind === 'stream' && g.anchor.ref === s.id))) continue
      cards.push({
        item: {
          id,
          membrane: m,
          anchor: { kind: 'stream', ref: s.id },
          intentionSource: { kind: 'stream', ref: s.id },
          targetConcepts: []
        },
        stored: false
      })
    }

    const done = new Map<string, GoalView>()
    const visiting = new Set<string>()
    const view = async (card: Card): Promise<GoalView> => {
      const cached = done.get(card.item.id)
      if (cached) return cached
      visiting.add(card.item.id)
      const kids: Array<{ id: string; anchor: GoalAnchor; status: GoalStatus }> = []
      for (const c of cards) {
        if (c.item.parent !== card.item.id || visiting.has(c.item.id)) continue
        const kid = await view(c)
        kids.push({ id: kid.id, anchor: kid.anchor, status: kid.status })
      }
      visiting.delete(card.item.id)
      const state = computeGoalState({ ...facts, goal: card.item, children: kids })
      const stream =
        card.item.anchor.kind === 'stream'
          ? facts.graph.workstreams.find((s) => s.id === card.item.anchor.ref)
          : undefined
      const assessment = await store.getAssessment(card.item.id)
      const out: GoalView = {
        ...card.item,
        ...state,
        title: stream?.name ?? card.item.anchor.ref,
        stored: card.stored,
        ...(assessment ? { assessment } : {})
      }
      done.set(card.item.id, out)
      return out
    }
    return Promise.all(cards.map(view))
  }

  return {
    list,

    async get(id, membrane, facts) {
      return (await list(membrane, facts)).find((v) => v.id === id)
    },

    pin: (membrane, input, actor) =>
      serial(async () => {
        const by = person(actor, 'pin a goal')
        const m = text(membrane, 'membrane')
        const anchor = cleanAnchor(input.anchor)
        const intentionSource = cleanSource(input.intentionSource)
        const targetConcepts = concepts(input.targetConcepts ?? [])
        const existing = await store.listGoals(m)
        if (existing.some((g) => g.anchor.kind === anchor.kind && g.anchor.ref === anchor.ref))
          throw new GoalError(`${anchor.ref} already has a goal`, 409)
        // A root goal has no stored item, so its id is accepted by its form. It names a stream of the membrane's graph.
        if (input.parent !== undefined && !existing.some((g) => g.id === input.parent) && !rootTaskId(input.parent))
          throw bad(`parent ${input.parent} is not a goal of ${m}`)
        return changed(
          m,
          await store.putGoal({
            id: `goal://${randomUUID()}`,
            membrane: m,
            anchor,
            intentionSource,
            ...(input.parent ? { parent: input.parent } : {}),
            targetConcepts,
            createdBy: by,
            createdAt: iso()
          })
        )
      }),

    unpin: (id, actor) =>
      serial(async () => {
        person(actor, 'unpin a goal')
        const item = await store.getGoal(id)
        if (!item || !(await store.deleteGoal(id))) throw new GoalError(`no stored goal ${id}`, 404)
        changed(item.membrane, undefined)
      }),

    setTargetConcepts: (id, membrane, list, actor) =>
      serial(async () => {
        const by = person(actor, 'set target concepts')
        const targetConcepts = concepts(list)
        const item = await storedOrRoot(id, text(membrane, 'membrane'), by)
        return changed(item!.membrane, await store.putGoal({ ...item!, targetConcepts }))
      }),

    setDriftVerdict: (id, membrane, level, actor) =>
      serial(async () => {
        const by = person(actor, 'confirm or dismiss drift')
        if (level !== null && !GOAL_DRIFT_VERDICT_LEVELS.includes(level))
          throw bad('the drift verdict must be confirmed, dismissed or null')
        const m = text(membrane, 'membrane')
        const item = (await storedOrRoot(id, m, by))!
        const { driftVerdict: _old, ...rest } = item
        if (level === null) {
          if (!(await store.getGoal(id))) throw new GoalError(`goal ${id} has no stored item to clear`, 404)
          return changed(m, await store.putGoal(rest))
        }
        const judged = (await store.getAssessment(id))?.basisHash ?? ''
        return changed(m, await store.putGoal({ ...rest, driftVerdict: { level, at: iso(), basisHash: judged } }))
      }),

    history: async (membrane, query = {}) => {
      const m = text(membrane, 'membrane')
      const { goal, before, limit } = query
      if (goal !== undefined) text(goal, 'goal')
      if (before !== undefined && (typeof before !== 'string' || Number.isNaN(Date.parse(before))))
        throw bad('before must be a date')
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1))
        throw bad('limit must be a whole number from 1')
      return store.listAssessments(m, {
        ...(goal !== undefined ? { goal } : {}),
        ...(before !== undefined ? { before: new Date(before).toISOString() } : {}),
        limit: Math.min(limit ?? ASSESSMENT_DEFAULT_LIMIT, ASSESSMENT_MAX_LIMIT)
      })
    },

    writeAssessment: (goalId, membrane, facts, output) =>
      serial(async () => {
        const m = text(membrane, 'membrane')
        const card = (await list(m, facts)).find((v) => v.id === goalId)
        if (!card) throw new GoalError(`no goal ${goalId}`, 404)
        const o = output as Record<string, unknown> | null
        if (!o || typeof o !== 'object' || Array.isArray(o)) throw bad('the assessment must be an object')
        const extra = Object.keys(o).filter((k) => !ASSESSMENT_KEYS.includes(k))
        if (extra.length) throw bad(`the assessment has an unknown field: ${extra.join(', ')}`)
        const stateLine = text(o.stateLine, 'stateLine')
        const stateText = text(o.stateText, 'stateText')
        if (stateLine.length > STATE_LINE_MAX) throw bad(`stateLine is longer than ${STATE_LINE_MAX} characters`)
        if (stateText.length > STATE_TEXT_MAX) throw bad(`stateText is longer than ${STATE_TEXT_MAX} characters`)
        const drift = o.drift === undefined ? undefined : cleanDrift(o.drift)
        const confidence = o.confidence
        if (typeof confidence !== 'number' || !(confidence >= 0 && confidence <= 1))
          throw bad('confidence must be a number from 0 to 1')
        return store.putAssessment({
          id: `goal-assessment://${randomUUID()}`,
          goal: goalId,
          membrane: m,
          title: card.title,
          status: card.status,
          progressDone: card.progressDone,
          progressTotal: card.progressTotal,
          progressBlocked: card.progressBlocked,
          stateLine,
          stateText,
          ...(drift ? { drift } : {}),
          openQuestions: cleanQuestions(o.openQuestions ?? []),
          blockers: cleanBlockers(o.blockers ?? []),
          confidence,
          basisHash: card.basisHash,
          assessedAt: iso()
        })
      })
  }
}
