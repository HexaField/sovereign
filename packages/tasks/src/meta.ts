// Forge meta store — saved Forge views, the `related` edges agents add
// between work-graph nodes, node categories set by rethink or the user, and
// the decisions (decision_open) and actions (action_open) agents open for the user,
// and the goal-state feed's goal items and assessments.
// Same resilience as the task store (durable.ts): memory for reads, AD4M for
// writes, outbox while AD4M is down, snapshot for restarts. Files:
// <dir>/meta-outbox.jsonl, <dir>/meta-snapshot.json.

import { randomUUID } from 'node:crypto'
import {
  ACTION_STATUSES,
  DECISION_SOURCE_KINDS,
  DECISION_STATUSES,
  GOAL_ANCHOR_KINDS,
  GOAL_DRIFT_LEVELS,
  GOAL_DRIFT_VERDICT_LEVELS,
  GOAL_SOURCE_KINDS,
  GOAL_STATUSES,
  ASSESSMENT_DEFAULT_LIMIT,
  ASSESSMENT_MAX_LIMIT,
  type Action,
  type AssessmentQuery,
  type GoalAnchor,
  type GoalAssessment,
  type GoalBlocker,
  type GoalDriftVerdict,
  type GoalItem,
  type GoalQuestion,
  type GoalSource,
  type ConceptRef,
  WORK_CATEGORIES,
  type Decision,
  type DecisionSource,
  type ForgeFilters,
  type ForgeView,
  type WorkCategory,
  type WorkEdgeKind,
  type WorkEdgeSource
} from '@sovereign/core'
import type { DurableBackend, DurableStatus } from './durable.js'
import { createDurable } from './durable.js'
import type { LinkGraph, LinkPattern, LinkTriple } from './link-graph.js'
import { fromLiteral, toLiteral } from './link-graph.js'
import { P, RDF_TYPE, T } from './ontology.js'

export type RelatedEdgeSource = WorkEdgeSource

/** A suggested edge between two work-graph nodes (WorkNode ids), `related` unless it says otherwise. */
export interface RelatedEdge {
  id: string
  from: string
  to: string
  kind: WorkEdgeKind
  reason: string
  /** 0..1 */
  confidence: number
  source: RelatedEdgeSource
  /** The user accepted it (the graph shows it as source 'user'). */
  accepted: boolean
  membrane: string | null
  createdAt: string
}

/** A view as stored: its place in the membrane's list beside the view itself. */
export type StoredView = ForgeView & { position?: number }

/** One source's category of a node: `forge-category://<membrane>/<source>/<node id>` (parts URI-encoded). */
export interface StoredCategory {
  id: string
  membrane: string
  nodeId: string
  category: WorkCategory
  source: CategorySource
  reason: string
  createdAt: string
}

export type CategorySource = 'rethink' | 'user'

/**
 * One source's place of a node or stream: `forge-place://<membrane>/<source>/<id>` (parts URI-encoded). A field
 * that is not set is absent; the record goes when none is left.
 */
export interface StoredPlace {
  id: string
  membrane: string
  nodeId: string
  source: CategorySource
  concept?: ConceptRef
  label?: string
  milestone?: string
  /** A Monday, YYYY-MM-DD. */
  sprint?: string
  reason: string
  createdAt: string
}

export interface ForgeMeta {
  views: Map<string, StoredView>
  edges: Map<string, RelatedEdge>
  categories: Map<string, StoredCategory>
  places: Map<string, StoredPlace>
  decisions: Map<string, Decision>
  actions: Map<string, Action>
  goals: Map<string, GoalItem>
  /** By assessment id. Append-only: many records per goal. The newest is the goal's current assessment. */
  assessments: Map<string, GoalAssessment>
}

export type ForgeMetaOp =
  | { type: 'view.put'; view: StoredView }
  | { type: 'view.delete'; id: string }
  | { type: 'edge.put'; edge: RelatedEdge }
  | { type: 'edge.delete'; id: string }
  | { type: 'category.put'; category: StoredCategory }
  | { type: 'category.delete'; id: string }
  | { type: 'place.put'; place: StoredPlace }
  | { type: 'place.delete'; id: string }
  | { type: 'decision.put'; decision: Decision }
  | { type: 'action.put'; action: Action }
  | { type: 'goal.put'; goal: GoalItem }
  | { type: 'goal.delete'; id: string }
  | { type: 'goalAssessment.put'; assessment: GoalAssessment }

const EDGE_SOURCES: readonly RelatedEdgeSource[] = ['sync', 'rethink', 'user']
const CATEGORY_SOURCES: readonly CategorySource[] = ['rethink', 'user']
const CATEGORY_PREFIX = 'forge-category://'
const PLACE_PREFIX = 'forge-place://'

export function placeId(membrane: string, source: CategorySource, nodeId: string): string {
  return `${PLACE_PREFIX}${encodeURIComponent(membrane)}/${source}/${encodeURIComponent(nodeId)}`
}

export function categoryId(membrane: string, source: CategorySource, nodeId: string): string {
  return `${CATEGORY_PREFIX}${encodeURIComponent(membrane)}/${source}/${encodeURIComponent(nodeId)}`
}

const EDGE_KINDS: readonly WorkEdgeKind[] = [
  'base',
  'merged-into',
  'closes',
  'references',
  'paired',
  'plans',
  'subtask',
  'related',
  'depends-on'
]

export function emptyForgeMeta(): ForgeMeta {
  return {
    views: new Map(),
    edges: new Map(),
    categories: new Map(),
    places: new Map(),
    decisions: new Map(),
    actions: new Map(),
    goals: new Map(),
    assessments: new Map()
  }
}

function cloneView<V extends ForgeView>(v: V): V {
  return structuredClone(v)
}

export function applyMetaOp(m: ForgeMeta, op: ForgeMetaOp): void {
  switch (op.type) {
    case 'view.put':
      m.views.set(op.view.id, cloneView(op.view))
      return
    case 'view.delete':
      m.views.delete(op.id)
      return
    case 'edge.put':
      m.edges.set(op.edge.id, { ...op.edge })
      return
    case 'edge.delete':
      m.edges.delete(op.id)
      return
    case 'category.put':
      m.categories.set(op.category.id, { ...op.category })
      return
    case 'category.delete':
      m.categories.delete(op.id)
      return
    case 'place.put':
      m.places.set(op.place.id, structuredClone(op.place))
      return
    case 'place.delete':
      m.places.delete(op.id)
      return
    case 'decision.put':
      m.decisions.set(op.decision.id, structuredClone(op.decision))
      return
    case 'action.put':
      m.actions.set(op.action.id, structuredClone(op.action))
      return
    case 'goal.put':
      m.goals.set(op.goal.id, structuredClone(op.goal))
      return
    case 'goal.delete':
      m.goals.delete(op.id)
      return
    case 'goalAssessment.put':
      m.assessments.set(op.assessment.id, structuredClone(op.assessment))
      return
  }
}

function reviveView(raw: any): StoredView | undefined {
  if (!raw || typeof raw.id !== 'string' || typeof raw.title !== 'string') return undefined
  const view: StoredView = {
    id: raw.id,
    membrane: String(raw.membrane ?? ''),
    title: raw.title,
    repos: Array.isArray(raw.repos) ? raw.repos.map(String) : [],
    filters: raw.filters && typeof raw.filters === 'object' ? raw.filters : {}
  }
  if (typeof raw.height === 'number' && Number.isFinite(raw.height)) view.height = raw.height
  if (typeof raw.position === 'number' && Number.isFinite(raw.position)) view.position = raw.position
  return view
}

function reviveEdge(raw: any): RelatedEdge | undefined {
  if (!raw || typeof raw.id !== 'string' || typeof raw.from !== 'string' || typeof raw.to !== 'string') return undefined
  return {
    id: raw.id,
    from: raw.from,
    to: raw.to,
    kind: EDGE_KINDS.includes(raw.kind) ? raw.kind : 'related',
    reason: String(raw.reason ?? ''),
    confidence: clampConfidence(Number(raw.confidence ?? 0)),
    source: EDGE_SOURCES.includes(raw.source) ? raw.source : 'rethink',
    accepted: raw.accepted === true || raw.accepted === 'true',
    membrane: raw.membrane ?? null,
    createdAt: String(raw.createdAt ?? new Date(0).toISOString())
  }
}

function reviveCategory(raw: any): StoredCategory | undefined {
  if (!raw || typeof raw.id !== 'string' || typeof raw.nodeId !== 'string' || typeof raw.membrane !== 'string')
    return undefined
  if (!WORK_CATEGORIES.includes(raw.category) || !CATEGORY_SOURCES.includes(raw.source)) return undefined
  return {
    id: raw.id,
    membrane: raw.membrane,
    nodeId: raw.nodeId,
    category: raw.category,
    source: raw.source,
    reason: String(raw.reason ?? ''),
    createdAt: String(raw.createdAt ?? new Date(0).toISOString())
  }
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

function reviveConcept(raw: any): ConceptRef | undefined {
  if (raw?.none === true) return { none: true }
  return text(raw?.repo) && text(raw?.page) ? { repo: raw.repo, page: raw.page } : undefined
}

function revivePlace(raw: any): StoredPlace | undefined {
  if (!raw || typeof raw.id !== 'string' || typeof raw.nodeId !== 'string' || typeof raw.membrane !== 'string')
    return undefined
  if (!CATEGORY_SOURCES.includes(raw.source)) return undefined
  const concept = reviveConcept(raw.concept)
  const place: StoredPlace = {
    id: raw.id,
    membrane: raw.membrane,
    nodeId: raw.nodeId,
    source: raw.source,
    ...(concept ? { concept } : {}),
    ...(text(raw.label) ? { label: raw.label } : {}),
    ...(text(raw.milestone) ? { milestone: raw.milestone } : {}),
    ...(text(raw.sprint) ? { sprint: raw.sprint } : {}),
    reason: String(raw.reason ?? ''),
    createdAt: String(raw.createdAt ?? new Date(0).toISOString())
  }
  return place.concept || place.label || place.milestone || place.sprint ? place : undefined
}

function reviveDecisionSource(raw: any): DecisionSource | undefined {
  if (!raw || typeof raw !== 'object' || !DECISION_SOURCE_KINDS.includes(raw.kind) || !text(raw.ref)) return undefined
  return { kind: raw.kind, ref: raw.ref, ...(text(raw.label) ? { label: raw.label } : {}) }
}

export function reviveDecision(raw: any): Decision | undefined {
  if (!raw || typeof raw.id !== 'string' || !text(raw.membrane) || !text(raw.question)) return undefined
  const options = Array.isArray(raw.options) ? raw.options.filter((o: unknown) => text(o)).map(String) : []
  const source = reviveDecisionSource(raw.source)
  return {
    id: raw.id,
    membrane: raw.membrane,
    question: raw.question,
    ...(text(raw.context) ? { context: raw.context } : {}),
    ...(options.length ? { options } : {}),
    ...(source ? { source } : {}),
    ...(text(raw.group) ? { group: raw.group } : {}),
    ...(text(raw.threadId) ? { threadId: raw.threadId } : {}),
    status: DECISION_STATUSES.includes(raw.status) ? raw.status : 'open',
    ...(text(raw.resolution) ? { resolution: raw.resolution } : {}),
    createdAt: String(raw.createdAt ?? new Date(0).toISOString()),
    ...(text(raw.resolvedAt) ? { resolvedAt: raw.resolvedAt } : {}),
    ...(text(raw.createdBy) ? { createdBy: raw.createdBy } : {})
  }
}

export function reviveAction(raw: any): Action | undefined {
  if (!raw || typeof raw.id !== 'string' || !text(raw.membrane) || !text(raw.what)) return undefined
  const source = reviveDecisionSource(raw.source)
  return {
    id: raw.id,
    membrane: raw.membrane,
    what: raw.what,
    why: typeof raw.why === 'string' ? raw.why : '',
    how: typeof raw.how === 'string' ? raw.how : '',
    ...(source ? { source } : {}),
    ...(text(raw.group) ? { group: raw.group } : {}),
    ...(text(raw.threadId) ? { threadId: raw.threadId } : {}),
    status: ACTION_STATUSES.includes(raw.status) ? raw.status : 'open',
    ...(text(raw.note) ? { note: raw.note } : {}),
    createdAt: String(raw.createdAt ?? new Date(0).toISOString()),
    ...(text(raw.doneAt) ? { doneAt: raw.doneAt } : {}),
    ...(text(raw.createdBy) ? { createdBy: raw.createdBy } : {})
  }
}

function reviveGoalSource(raw: any): GoalSource | undefined {
  return raw && GOAL_SOURCE_KINDS.includes(raw.kind) && text(raw.ref) ? { kind: raw.kind, ref: raw.ref } : undefined
}

function reviveGoalAnchor(raw: any): GoalAnchor | undefined {
  return raw && GOAL_ANCHOR_KINDS.includes(raw.kind) && text(raw.ref) ? { kind: raw.kind, ref: raw.ref } : undefined
}

function reviveVerdict(raw: any): GoalDriftVerdict | undefined {
  return raw && GOAL_DRIFT_VERDICT_LEVELS.includes(raw.level) && text(raw.at)
    ? { level: raw.level, at: raw.at, basisHash: String(raw.basisHash ?? '') }
    : undefined
}

const strings = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((s): s is string => text(s) !== undefined) : []

function reviveBlockers(raw: unknown): GoalBlocker[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((b) => text(b?.text))
    .map((b) => ({ text: b.text as string, evidence: strings(b.evidence) }))
}

function reviveQuestions(raw: unknown): GoalQuestion[] {
  return (Array.isArray(raw) ? raw : [])
    .filter((q) => text(q?.text))
    .map((q) => ({ text: q.text as string, ...(text(q.decisionId) ? { decisionId: q.decisionId as string } : {}) }))
}

export function reviveGoal(raw: any): GoalItem | undefined {
  const anchor = reviveGoalAnchor(raw?.anchor)
  const source = reviveGoalSource(raw?.intentionSource)
  if (!raw || typeof raw.id !== 'string' || !text(raw.membrane) || !anchor || !source) return undefined
  const verdict = reviveVerdict(raw.driftVerdict)
  return {
    id: raw.id,
    membrane: raw.membrane,
    anchor,
    intentionSource: source,
    ...(text(raw.parent) ? { parent: raw.parent } : {}),
    targetConcepts: strings(raw.targetConcepts),
    ...(verdict ? { driftVerdict: verdict } : {}),
    createdBy: String(raw.createdBy ?? ''),
    createdAt: String(raw.createdAt ?? new Date(0).toISOString())
  }
}

/** Newest first: the later `assessedAt`, then the greater `id`. */
function newestFirst(a: GoalAssessment, b: GoalAssessment): number {
  return a.assessedAt === b.assessedAt ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.assessedAt < b.assessedAt ? 1 : -1
}

export function reviveAssessment(raw: any): GoalAssessment | undefined {
  if (!raw || !text(raw.id) || !text(raw.goal) || !text(raw.membrane)) return undefined
  if (typeof raw.stateLine !== 'string' || typeof raw.stateText !== 'string') return undefined
  if (!GOAL_STATUSES.includes(raw.status)) return undefined
  const count = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0)
  const drift = raw.drift
  const confidence = Number(raw.confidence)
  return {
    id: raw.id,
    goal: raw.goal,
    membrane: raw.membrane,
    title: String(raw.title ?? ''),
    status: raw.status,
    progressDone: count(raw.progressDone),
    progressTotal: count(raw.progressTotal),
    progressBlocked: count(raw.progressBlocked),
    stateLine: raw.stateLine,
    stateText: raw.stateText,
    ...(drift && GOAL_DRIFT_LEVELS.includes(drift.level)
      ? { drift: { level: drift.level, text: String(drift.text ?? ''), evidence: strings(drift.evidence) } }
      : {}),
    openQuestions: reviveQuestions(raw.openQuestions),
    blockers: reviveBlockers(raw.blockers),
    confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0,
    basisHash: String(raw.basisHash ?? ''),
    assessedAt: String(raw.assessedAt ?? new Date(0).toISOString())
  }
}

function clampConfidence(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

export function reviveMetaOp(raw: unknown): ForgeMetaOp | undefined {
  const op = raw as ForgeMetaOp
  if (!op || typeof op !== 'object') return undefined
  switch (op.type) {
    case 'view.put': {
      const view = reviveView(op.view)
      return view ? { type: 'view.put', view } : undefined
    }
    case 'edge.put': {
      const edge = reviveEdge(op.edge)
      return edge ? { type: 'edge.put', edge } : undefined
    }
    case 'category.put': {
      const category = reviveCategory(op.category)
      return category ? { type: 'category.put', category } : undefined
    }
    case 'place.put': {
      const place = revivePlace(op.place)
      return place ? { type: 'place.put', place } : undefined
    }
    case 'decision.put': {
      const decision = reviveDecision(op.decision)
      return decision ? { type: 'decision.put', decision } : undefined
    }
    case 'action.put': {
      const action = reviveAction(op.action)
      return action ? { type: 'action.put', action } : undefined
    }
    case 'goal.put': {
      const goal = reviveGoal(op.goal)
      return goal ? { type: 'goal.put', goal } : undefined
    }
    case 'goalAssessment.put': {
      const assessment = reviveAssessment(op.assessment)
      return assessment ? { type: 'goalAssessment.put', assessment } : undefined
    }
    case 'view.delete':
    case 'edge.delete':
    case 'category.delete':
    case 'place.delete':
    case 'goal.delete':
      return typeof op.id === 'string' ? { type: op.type, id: op.id } : undefined
    default:
      return undefined
  }
}

// ── AD4M mapping ──────────────────────────────────────────────────────

export function metaOpMutations(op: ForgeMetaOp): { add: LinkTriple[]; removeMatching: LinkPattern[] } {
  switch (op.type) {
    case 'view.put': {
      const v = op.view
      const add: LinkTriple[] = [
        { source: v.id, predicate: RDF_TYPE, target: T.ForgeView },
        { source: v.id, predicate: P.membrane, target: toLiteral(v.membrane) },
        { source: v.id, predicate: P.title, target: toLiteral(v.title) },
        { source: v.id, predicate: P.filters, target: toLiteral(JSON.stringify(v.filters ?? {})) },
        ...[...new Set(v.repos)].map((r) => ({ source: v.id, predicate: P.repo, target: toLiteral(r) }))
      ]
      if (v.height !== undefined) add.push({ source: v.id, predicate: P.height, target: toLiteral(String(v.height)) })
      if (v.position !== undefined)
        add.push({ source: v.id, predicate: P.position, target: toLiteral(String(v.position)) })
      return { add, removeMatching: [{ source: v.id }] }
    }
    case 'edge.put': {
      const e = op.edge
      const add: LinkTriple[] = [
        { source: e.id, predicate: RDF_TYPE, target: T.RelatedEdge },
        { source: e.id, predicate: P.from, target: toLiteral(e.from) },
        { source: e.id, predicate: P.to, target: toLiteral(e.to) },
        { source: e.id, predicate: P.kind, target: toLiteral(e.kind) },
        { source: e.id, predicate: P.accepted, target: toLiteral(String(e.accepted)) },
        { source: e.id, predicate: P.reason, target: toLiteral(e.reason) },
        { source: e.id, predicate: P.confidence, target: toLiteral(String(e.confidence)) },
        { source: e.id, predicate: P.source, target: toLiteral(e.source) },
        { source: e.id, predicate: P.createdAt, target: toLiteral(e.createdAt) }
      ]
      if (e.membrane) add.push({ source: e.id, predicate: P.membrane, target: toLiteral(e.membrane) })
      return { add, removeMatching: [{ source: e.id }] }
    }
    case 'category.put': {
      const c = op.category
      const add: LinkTriple[] = [
        { source: c.id, predicate: RDF_TYPE, target: T.NodeCategory },
        { source: c.id, predicate: P.membrane, target: toLiteral(c.membrane) },
        { source: c.id, predicate: P.node, target: toLiteral(c.nodeId) },
        { source: c.id, predicate: P.category, target: toLiteral(c.category) },
        { source: c.id, predicate: P.source, target: toLiteral(c.source) },
        { source: c.id, predicate: P.reason, target: toLiteral(c.reason) },
        { source: c.id, predicate: P.createdAt, target: toLiteral(c.createdAt) }
      ]
      return { add, removeMatching: [{ source: c.id }] }
    }
    case 'place.put': {
      const p = op.place
      const add: LinkTriple[] = [
        { source: p.id, predicate: RDF_TYPE, target: T.NodePlace },
        { source: p.id, predicate: P.membrane, target: toLiteral(p.membrane) },
        { source: p.id, predicate: P.node, target: toLiteral(p.nodeId) },
        { source: p.id, predicate: P.source, target: toLiteral(p.source) },
        { source: p.id, predicate: P.reason, target: toLiteral(p.reason) },
        { source: p.id, predicate: P.createdAt, target: toLiteral(p.createdAt) }
      ]
      if (p.concept) add.push({ source: p.id, predicate: P.concept, target: toLiteral(JSON.stringify(p.concept)) })
      if (p.label) add.push({ source: p.id, predicate: P.label, target: toLiteral(p.label) })
      if (p.milestone) add.push({ source: p.id, predicate: P.milestone, target: toLiteral(p.milestone) })
      if (p.sprint) add.push({ source: p.id, predicate: P.sprint, target: toLiteral(p.sprint) })
      return { add, removeMatching: [{ source: p.id }] }
    }
    case 'decision.put': {
      const d = op.decision
      const add: LinkTriple[] = [
        { source: d.id, predicate: RDF_TYPE, target: T.Decision },
        { source: d.id, predicate: P.membrane, target: toLiteral(d.membrane) },
        { source: d.id, predicate: P.question, target: toLiteral(d.question) },
        { source: d.id, predicate: P.decisionStatus, target: toLiteral(d.status) },
        { source: d.id, predicate: P.createdAt, target: toLiteral(d.createdAt) }
      ]
      const opt = (predicate: string, value: string | undefined) => {
        if (value) add.push({ source: d.id, predicate, target: toLiteral(value) })
      }
      opt(P.context, d.context)
      opt(P.options, d.options?.length ? JSON.stringify(d.options) : undefined)
      opt(P.origin, d.source ? JSON.stringify(d.source) : undefined)
      opt(P.group, d.group)
      opt(P.threadId, d.threadId)
      opt(P.resolution, d.resolution)
      opt(P.resolvedAt, d.resolvedAt)
      opt(P.createdBy, d.createdBy)
      return { add, removeMatching: [{ source: d.id }] }
    }
    case 'action.put': {
      const a = op.action
      const add: LinkTriple[] = [
        { source: a.id, predicate: RDF_TYPE, target: T.Action },
        { source: a.id, predicate: P.membrane, target: toLiteral(a.membrane) },
        { source: a.id, predicate: P.what, target: toLiteral(a.what) },
        { source: a.id, predicate: P.actionStatus, target: toLiteral(a.status) },
        { source: a.id, predicate: P.createdAt, target: toLiteral(a.createdAt) }
      ]
      const opt = (predicate: string, value: string | undefined) => {
        if (value) add.push({ source: a.id, predicate, target: toLiteral(value) })
      }
      opt(P.why, a.why)
      opt(P.how, a.how)
      opt(P.origin, a.source ? JSON.stringify(a.source) : undefined)
      opt(P.group, a.group)
      opt(P.threadId, a.threadId)
      opt(P.note, a.note)
      opt(P.doneAt, a.doneAt)
      opt(P.createdBy, a.createdBy)
      return { add, removeMatching: [{ source: a.id }] }
    }
    case 'goal.put': {
      const g = op.goal
      const add: LinkTriple[] = [
        { source: g.id, predicate: RDF_TYPE, target: T.GoalItem },
        { source: g.id, predicate: P.membrane, target: toLiteral(g.membrane) },
        { source: g.id, predicate: P.anchor, target: toLiteral(JSON.stringify(g.anchor)) },
        { source: g.id, predicate: P.intentionSource, target: toLiteral(JSON.stringify(g.intentionSource)) },
        { source: g.id, predicate: P.createdBy, target: toLiteral(g.createdBy) },
        { source: g.id, predicate: P.createdAt, target: toLiteral(g.createdAt) },
        ...[...new Set(g.targetConcepts)].map((c) => ({
          source: g.id,
          predicate: P.targetConcept,
          target: toLiteral(c)
        }))
      ]
      const opt = (predicate: string, value: string | undefined) => {
        if (value) add.push({ source: g.id, predicate, target: toLiteral(value) })
      }
      opt(P.parent, g.parent)
      opt(P.driftVerdict, g.driftVerdict ? JSON.stringify(g.driftVerdict) : undefined)
      return { add, removeMatching: [{ source: g.id }] }
    }
    case 'goalAssessment.put': {
      const a = op.assessment
      const id = a.id
      const add: LinkTriple[] = [
        { source: id, predicate: RDF_TYPE, target: T.GoalAssessment },
        { source: id, predicate: P.goal, target: toLiteral(a.goal) },
        { source: id, predicate: P.membrane, target: toLiteral(a.membrane) },
        { source: id, predicate: P.title, target: toLiteral(a.title) },
        { source: id, predicate: P.goalStatus, target: toLiteral(a.status) },
        { source: id, predicate: P.progressDone, target: toLiteral(String(a.progressDone)) },
        { source: id, predicate: P.progressTotal, target: toLiteral(String(a.progressTotal)) },
        { source: id, predicate: P.progressBlocked, target: toLiteral(String(a.progressBlocked)) },
        { source: id, predicate: P.stateLine, target: toLiteral(a.stateLine) },
        { source: id, predicate: P.stateText, target: toLiteral(a.stateText) },
        { source: id, predicate: P.openQuestions, target: toLiteral(JSON.stringify(a.openQuestions)) },
        { source: id, predicate: P.blockers, target: toLiteral(JSON.stringify(a.blockers)) },
        { source: id, predicate: P.confidence, target: toLiteral(String(a.confidence)) },
        { source: id, predicate: P.basisHash, target: toLiteral(a.basisHash) },
        { source: id, predicate: P.assessedAt, target: toLiteral(a.assessedAt) }
      ]
      if (a.drift) add.push({ source: id, predicate: P.drift, target: toLiteral(JSON.stringify(a.drift)) })
      return { add, removeMatching: [{ source: id }] }
    }
    case 'view.delete':
    case 'edge.delete':
    case 'category.delete':
    case 'place.delete':
    case 'goal.delete':
      return { add: [], removeMatching: [{ source: op.id }] }
  }
}

export function forgeMetaFromLinks(links: LinkTriple[]): ForgeMeta {
  const m = emptyForgeMeta()
  const views = new Map<string, Record<string, any>>()
  const edges = new Map<string, Record<string, any>>()
  const categories = new Map<string, Record<string, any>>()
  const places = new Map<string, Record<string, any>>()
  const decisions = new Map<string, Record<string, any>>()
  const actions = new Map<string, Record<string, any>>()
  const goals = new Map<string, Record<string, any>>()
  const assessments = new Map<string, Record<string, any>>()
  for (const l of links) {
    if (l.predicate !== RDF_TYPE) continue
    if (l.target === T.ForgeView) views.set(l.source, { id: l.source, repos: [] })
    else if (l.target === T.RelatedEdge) edges.set(l.source, { id: l.source })
    else if (l.target === T.NodeCategory) categories.set(l.source, { id: l.source })
    else if (l.target === T.NodePlace) places.set(l.source, { id: l.source })
    else if (l.target === T.Decision) decisions.set(l.source, { id: l.source })
    else if (l.target === T.Action) actions.set(l.source, { id: l.source })
    else if (l.target === T.GoalItem) goals.set(l.source, { id: l.source, targetConcepts: [] })
    else if (l.target === T.GoalAssessment) assessments.set(l.source, { id: l.source })
  }
  for (const l of links) {
    const v = views.get(l.source)
    if (v) {
      const value = fromLiteral(l.target)
      if (l.predicate === P.membrane) v.membrane = value
      else if (l.predicate === P.title) v.title = value
      else if (l.predicate === P.repo) v.repos.push(value)
      else if (l.predicate === P.height) v.height = Number(value)
      else if (l.predicate === P.position) v.position = Number(value)
      else if (l.predicate === P.filters) {
        try {
          v.filters = JSON.parse(value)
        } catch {
          v.filters = {}
        }
      }
      continue
    }
    const e = edges.get(l.source)
    if (e) {
      const value = fromLiteral(l.target)
      if (l.predicate === P.from) e.from = value
      else if (l.predicate === P.to) e.to = value
      else if (l.predicate === P.kind) e.kind = value
      else if (l.predicate === P.accepted) e.accepted = value
      else if (l.predicate === P.reason) e.reason = value
      else if (l.predicate === P.confidence) e.confidence = Number(value)
      else if (l.predicate === P.source) e.source = value
      else if (l.predicate === P.membrane) e.membrane = value
      else if (l.predicate === P.createdAt) e.createdAt = value
      continue
    }
    const c = categories.get(l.source)
    if (c) {
      const value = fromLiteral(l.target)
      if (l.predicate === P.membrane) c.membrane = value
      else if (l.predicate === P.node) c.nodeId = value
      else if (l.predicate === P.category) c.category = value
      else if (l.predicate === P.source) c.source = value
      else if (l.predicate === P.reason) c.reason = value
      else if (l.predicate === P.createdAt) c.createdAt = value
      continue
    }
    const pl = places.get(l.source)
    if (pl) {
      const value = fromLiteral(l.target)
      if (l.predicate === P.membrane) pl.membrane = value
      else if (l.predicate === P.node) pl.nodeId = value
      else if (l.predicate === P.source) pl.source = value
      else if (l.predicate === P.reason) pl.reason = value
      else if (l.predicate === P.createdAt) pl.createdAt = value
      else if (l.predicate === P.label) pl.label = value
      else if (l.predicate === P.milestone) pl.milestone = value
      else if (l.predicate === P.sprint) pl.sprint = value
      else if (l.predicate === P.concept) {
        try {
          pl.concept = JSON.parse(value)
        } catch {
          /* an unreadable concept is left out */
        }
      }
      continue
    }
    const d = decisions.get(l.source)
    if (d) {
      const value = fromLiteral(l.target)
      const parsed = () => {
        try {
          return JSON.parse(value)
        } catch {
          return undefined
        }
      }
      if (l.predicate === P.membrane) d.membrane = value
      else if (l.predicate === P.question) d.question = value
      else if (l.predicate === P.context) d.context = value
      else if (l.predicate === P.options) d.options = parsed()
      else if (l.predicate === P.origin) d.source = parsed()
      else if (l.predicate === P.group) d.group = value
      else if (l.predicate === P.threadId) d.threadId = value
      else if (l.predicate === P.decisionStatus) d.status = value
      else if (l.predicate === P.resolution) d.resolution = value
      else if (l.predicate === P.resolvedAt) d.resolvedAt = value
      else if (l.predicate === P.createdBy) d.createdBy = value
      else if (l.predicate === P.createdAt) d.createdAt = value
      continue
    }
    const parseJson = (value: string): unknown => {
      try {
        return JSON.parse(value)
      } catch {
        return undefined
      }
    }
    const g = goals.get(l.source)
    if (g) {
      const value = fromLiteral(l.target)
      if (l.predicate === P.membrane) g.membrane = value
      else if (l.predicate === P.anchor) g.anchor = parseJson(value)
      else if (l.predicate === P.parent) g.parent = value
      else if (l.predicate === P.targetConcept) g.targetConcepts.push(value)
      else if (l.predicate === P.intentionSource) g.intentionSource = parseJson(value)
      else if (l.predicate === P.driftVerdict) g.driftVerdict = parseJson(value)
      else if (l.predicate === P.createdBy) g.createdBy = value
      else if (l.predicate === P.createdAt) g.createdAt = value
      continue
    }
    const as = assessments.get(l.source)
    if (as) {
      const value = fromLiteral(l.target)
      if (l.predicate === P.goal) as.goal = value
      else if (l.predicate === P.membrane) as.membrane = value
      else if (l.predicate === P.title) as.title = value
      else if (l.predicate === P.goalStatus) as.status = value
      else if (l.predicate === P.progressDone) as.progressDone = value
      else if (l.predicate === P.progressTotal) as.progressTotal = value
      else if (l.predicate === P.progressBlocked) as.progressBlocked = value
      else if (l.predicate === P.stateLine) as.stateLine = value
      else if (l.predicate === P.stateText) as.stateText = value
      else if (l.predicate === P.drift) as.drift = parseJson(value)
      else if (l.predicate === P.openQuestions) as.openQuestions = parseJson(value)
      else if (l.predicate === P.blockers) as.blockers = parseJson(value)
      else if (l.predicate === P.confidence) as.confidence = value
      else if (l.predicate === P.basisHash) as.basisHash = value
      else if (l.predicate === P.assessedAt) as.assessedAt = value
      continue
    }
    const a = actions.get(l.source)
    if (a) {
      const value = fromLiteral(l.target)
      if (l.predicate === P.membrane) a.membrane = value
      else if (l.predicate === P.what) a.what = value
      else if (l.predicate === P.why) a.why = value
      else if (l.predicate === P.how) a.how = value
      else if (l.predicate === P.origin) {
        try {
          a.source = JSON.parse(value)
        } catch {
          /* an unreadable source is left out */
        }
      } else if (l.predicate === P.group) a.group = value
      else if (l.predicate === P.threadId) a.threadId = value
      else if (l.predicate === P.actionStatus) a.status = value
      else if (l.predicate === P.note) a.note = value
      else if (l.predicate === P.doneAt) a.doneAt = value
      else if (l.predicate === P.createdBy) a.createdBy = value
      else if (l.predicate === P.createdAt) a.createdAt = value
    }
  }
  for (const raw of views.values()) {
    const v = reviveView(raw)
    if (v) m.views.set(v.id, v)
  }
  for (const raw of edges.values()) {
    const e = reviveEdge(raw)
    if (e) m.edges.set(e.id, e)
  }
  for (const raw of categories.values()) {
    const c = reviveCategory(raw)
    if (c) m.categories.set(c.id, c)
  }
  for (const raw of places.values()) {
    const p = revivePlace(raw)
    if (p) m.places.set(p.id, p)
  }
  for (const raw of decisions.values()) {
    const d = reviveDecision(raw)
    if (d) m.decisions.set(d.id, d)
  }
  for (const raw of actions.values()) {
    const a = reviveAction(raw)
    if (a) m.actions.set(a.id, a)
  }
  for (const raw of goals.values()) {
    const goal = reviveGoal(raw)
    if (goal) m.goals.set(goal.id, goal)
  }
  for (const raw of assessments.values()) {
    const assessment = reviveAssessment(raw)
    if (assessment) m.assessments.set(assessment.id, assessment)
  }
  return m
}

function createAd4mMetaBackend(graph: LinkGraph): DurableBackend<ForgeMeta, ForgeMetaOp> {
  return {
    id: graph.id,
    load: async () => forgeMetaFromLinks(await graph.all()),
    apply: (op) => graph.mutate(metaOpMutations(op)),
    ping: () => graph.ping()
  }
}

// ── Store ─────────────────────────────────────────────────────────────

export interface SaveViewInput {
  id?: string
  membrane: string
  title: string
  repos?: string[]
  filters?: ForgeFilters
  height?: number
  /** Place in the membrane's list. */
  position?: number
}

export interface AddEdgeInput {
  from: string
  to: string
  /** Default 'related'. */
  kind?: WorkEdgeKind
  reason: string
  confidence?: number
  source: RelatedEdgeSource
  membrane?: string | null
}

export interface ForgeMetaStore {
  /** Views by position, then in the order they were added. */
  listViews(membrane?: string): StoredView[]
  getView(id: string): StoredView | null
  /** Create (no id) or replace (existing id) a view. */
  saveView(input: SaveViewInput): StoredView
  deleteView(id: string): boolean
  listEdges(filter?: { membrane?: string; node?: string; source?: RelatedEdgeSource }): RelatedEdge[]
  /** Add an edge; an edge of the same kind between the same two nodes (either direction) is updated instead. */
  addEdge(input: AddEdgeInput): RelatedEdge
  /** Mark an edge accepted by the user; false when there is no such edge. */
  acceptEdge(id: string): boolean
  deleteEdge(id: string): boolean
  listPlaces(membrane?: string): StoredPlace[]
  /**
   * Change one source's place of a node or stream: a field left out stays, null clears it; the record goes
   * when none is left (null). `reason` replaces the stored one when given.
   */
  setPlace(input: {
    membrane: string
    nodeId: string
    source: CategorySource
    concept?: ConceptRef | null
    label?: string | null
    milestone?: string | null
    sprint?: string | null
    reason?: string
  }): StoredPlace | null
  listCategories(membrane?: string): StoredCategory[]
  /** Set one source's category of a node (replacing that source's previous one); null clears it. */
  setCategory(input: {
    membrane: string
    nodeId: string
    source: CategorySource
    category: WorkCategory | null
    reason?: string
  }): StoredCategory | null
  /** A membrane's decisions (every membrane's without one), oldest first. */
  listDecisions(membrane?: string): Decision[]
  getDecision(id: string): Decision | null
  /** Store a decision whole: create, or replace the one with its id. */
  putDecision(decision: Decision): Decision
  /** A membrane's actions (every membrane's without one), oldest first. */
  listActions(membrane?: string): Action[]
  getAction(id: string): Action | null
  /** Store an action whole: create, or replace the one with its id. */
  putAction(action: Action): Action
  /** A membrane's goal items, oldest first. */
  listGoals(membrane: string): GoalItem[]
  getGoal(id: string): GoalItem | null
  /** Store a goal item whole: create, or replace the one with its id. */
  putGoal(goal: GoalItem): GoalItem
  /** Remove a goal item; false when there is none. */
  deleteGoal(id: string): boolean
  /** The goal's newest assessment (`assessedAt`, then `id`). */
  getAssessment(goalId: string): GoalAssessment | null
  /** Append a record. Throws when its id is already stored: a record is never replaced. */
  putAssessment(assessment: GoalAssessment): GoalAssessment
  /** The membrane's records, newest first. `limit` defaults to 50 and is cut to 200. */
  listAssessments(membrane: string, query?: AssessmentQuery): GoalAssessment[]
  status(): DurableStatus
  settled(): Promise<void>
  sync(): Promise<void>
  dispose(): void
}

export interface ForgeMetaStoreOptions {
  dir: string
  connect: (() => Promise<LinkGraph>) | null
  onReconnect?: (cb: () => void) => () => void
  retryMs?: number
  callTimeoutMs?: number
  snapshotDelayMs?: number
  log?: Pick<Console, 'log' | 'warn' | 'error'>
}

export const META_OUTBOX_FILE = 'meta-outbox.jsonl'
export const META_SNAPSHOT_FILE = 'meta-snapshot.json'

export function createForgeMetaStore(opts: ForgeMetaStoreOptions): ForgeMetaStore {
  const connect = opts.connect
  const durable = createDurable<ForgeMeta, ForgeMetaOp>({
    name: 'forge-meta',
    dir: opts.dir,
    outboxFile: META_OUTBOX_FILE,
    snapshotFile: META_SNAPSHOT_FILE,
    connect: connect ? async () => createAd4mMetaBackend(await connect()) : null,
    onReconnect: opts.onReconnect,
    empty: emptyForgeMeta,
    apply: applyMetaOp,
    serialize: (m) => ({
      views: [...m.views.values()],
      edges: [...m.edges.values()],
      categories: [...m.categories.values()],
      places: [...m.places.values()],
      decisions: [...m.decisions.values()],
      actions: [...m.actions.values()],
      goals: [...m.goals.values()],
      assessments: [...m.assessments.values()]
    }),
    deserialize: (raw: any) => {
      const m = emptyForgeMeta()
      for (const v of raw?.views ?? []) {
        const view = reviveView(v)
        if (view) m.views.set(view.id, view)
      }
      for (const e of raw?.edges ?? []) {
        const edge = reviveEdge(e)
        if (edge) m.edges.set(edge.id, edge)
      }
      for (const c of raw?.categories ?? []) {
        const category = reviveCategory(c)
        if (category) m.categories.set(category.id, category)
      }
      for (const p of raw?.places ?? []) {
        const place = revivePlace(p)
        if (place) m.places.set(place.id, place)
      }
      for (const d of raw?.decisions ?? []) {
        const decision = reviveDecision(d)
        if (decision) m.decisions.set(decision.id, decision)
      }
      for (const a of raw?.actions ?? []) {
        const action = reviveAction(a)
        if (action) m.actions.set(action.id, action)
      }
      for (const g of raw?.goals ?? []) {
        const goal = reviveGoal(g)
        if (goal) m.goals.set(goal.id, goal)
      }
      for (const a of raw?.assessments ?? []) {
        const assessment = reviveAssessment(a)
        if (assessment) m.assessments.set(assessment.id, assessment)
      }
      return m
    },
    reviveOp: reviveMetaOp,
    seedOps: (m) => [
      ...[...m.views.values()].map((view): ForgeMetaOp => ({ type: 'view.put', view })),
      ...[...m.edges.values()].map((edge): ForgeMetaOp => ({ type: 'edge.put', edge })),
      ...[...m.categories.values()].map((category): ForgeMetaOp => ({ type: 'category.put', category })),
      ...[...m.places.values()].map((place): ForgeMetaOp => ({ type: 'place.put', place })),
      ...[...m.decisions.values()].map((decision): ForgeMetaOp => ({ type: 'decision.put', decision })),
      ...[...m.actions.values()].map((action): ForgeMetaOp => ({ type: 'action.put', action })),
      ...[...m.goals.values()].map((goal): ForgeMetaOp => ({ type: 'goal.put', goal })),
      ...[...m.assessments.values()].map((assessment): ForgeMetaOp => ({ type: 'goalAssessment.put', assessment }))
    ],
    isEmpty: (m) =>
      m.views.size === 0 &&
      m.edges.size === 0 &&
      m.categories.size === 0 &&
      m.places.size === 0 &&
      m.decisions.size === 0 &&
      m.actions.size === 0 &&
      m.goals.size === 0 &&
      m.assessments.size === 0,
    retryMs: opts.retryMs,
    callTimeoutMs: opts.callTimeoutMs,
    snapshotDelayMs: opts.snapshotDelayMs,
    log: opts.log
  })
  const state = durable.state

  return {
    listViews(membrane) {
      const at = (v: StoredView) => v.position ?? Number.POSITIVE_INFINITY
      return [...state().views.values()]
        .filter((v) => membrane === undefined || v.membrane === membrane)
        .sort((a, b) => (at(a) === at(b) ? 0 : at(a) - at(b)))
        .map(cloneView)
    },
    getView(id) {
      const v = state().views.get(id)
      return v ? cloneView(v) : null
    },
    saveView(input) {
      if (!input.title?.trim()) throw new Error('A view needs a title')
      if (!input.membrane?.trim()) throw new Error('A view needs a membrane')
      const view: StoredView = {
        id: input.id ?? `forge-view://${randomUUID()}`,
        membrane: input.membrane,
        title: input.title.trim(),
        repos: [...new Set(input.repos ?? [])],
        filters: input.filters ?? {}
      }
      if (input.height !== undefined) view.height = input.height
      if (input.position !== undefined) view.position = input.position
      durable.write({ type: 'view.put', view })
      return cloneView(view)
    },
    deleteView(id) {
      if (!state().views.has(id)) return false
      durable.write({ type: 'view.delete', id })
      return true
    },
    listEdges(filter = {}) {
      return [...state().edges.values()]
        .filter((e) => filter.membrane === undefined || e.membrane === filter.membrane)
        .filter((e) => filter.node === undefined || e.from === filter.node || e.to === filter.node)
        .filter((e) => filter.source === undefined || e.source === filter.source)
        .map((e) => ({ ...e }))
    },
    addEdge(input) {
      if (!input.from || !input.to) throw new Error('An edge needs from and to')
      if (input.from === input.to) throw new Error('An edge cannot join a node to itself')
      if (!EDGE_SOURCES.includes(input.source)) throw new Error(`Unknown edge source: ${input.source}`)
      const kind = input.kind ?? 'related'
      if (!EDGE_KINDS.includes(kind)) throw new Error(`Unknown edge kind: ${kind}`)
      const existing = [...state().edges.values()].find(
        (e) =>
          e.kind === kind &&
          ((e.from === input.from && e.to === input.to) || (e.from === input.to && e.to === input.from))
      )
      const edge: RelatedEdge = {
        id: existing?.id ?? `forge-edge://${randomUUID()}`,
        from: existing?.from ?? input.from,
        to: existing?.to ?? input.to,
        kind,
        reason: input.reason,
        confidence: clampConfidence(input.confidence ?? 0.5),
        source: input.source,
        accepted: existing?.accepted ?? false,
        membrane: input.membrane ?? existing?.membrane ?? null,
        createdAt: existing?.createdAt ?? new Date().toISOString()
      }
      durable.write({ type: 'edge.put', edge })
      return { ...edge }
    },
    acceptEdge(id) {
      const e = state().edges.get(id)
      if (!e) return false
      if (!e.accepted) durable.write({ type: 'edge.put', edge: { ...e, accepted: true } })
      return true
    },
    deleteEdge(id) {
      if (!state().edges.has(id)) return false
      durable.write({ type: 'edge.delete', id })
      return true
    },
    listCategories(membrane) {
      return [...state().categories.values()]
        .filter((c) => membrane === undefined || c.membrane === membrane)
        .map((c) => ({ ...c }))
    },
    setCategory(input) {
      if (!input.membrane || !input.nodeId) throw new Error('A category needs a membrane and a node')
      if (!CATEGORY_SOURCES.includes(input.source)) throw new Error(`Unknown category source: ${input.source}`)
      const id = categoryId(input.membrane, input.source, input.nodeId)
      if (input.category === null) {
        if (state().categories.has(id)) durable.write({ type: 'category.delete', id })
        return null
      }
      if (!WORK_CATEGORIES.includes(input.category)) throw new Error(`Unknown category: ${input.category}`)
      const category: StoredCategory = {
        id,
        membrane: input.membrane,
        nodeId: input.nodeId,
        category: input.category,
        source: input.source,
        reason: input.reason ?? '',
        createdAt: new Date().toISOString()
      }
      durable.write({ type: 'category.put', category })
      return { ...category }
    },
    listPlaces(membrane) {
      return [...state().places.values()]
        .filter((p) => membrane === undefined || p.membrane === membrane)
        .map((p) => structuredClone(p))
    },
    setPlace(input) {
      if (!input.membrane || !input.nodeId) throw new Error('A place needs a membrane and a node')
      if (!CATEGORY_SOURCES.includes(input.source)) throw new Error(`Unknown place source: ${input.source}`)
      const id = placeId(input.membrane, input.source, input.nodeId)
      const before = state().places.get(id)
      const field = <K extends 'concept' | 'label' | 'milestone' | 'sprint'>(
        k: K,
        next: StoredPlace[K] | null | undefined
      ) => (next === undefined ? before?.[k] : (next ?? undefined))
      const concept = field('concept', input.concept)
      const label = field('label', input.label)
      const milestone = field('milestone', input.milestone)
      const sprint = field('sprint', input.sprint)
      if (!concept && !label && !milestone && !sprint) {
        if (before) durable.write({ type: 'place.delete', id })
        return null
      }
      const place: StoredPlace = {
        id,
        membrane: input.membrane,
        nodeId: input.nodeId,
        source: input.source,
        ...(concept ? { concept } : {}),
        ...(label ? { label } : {}),
        ...(milestone ? { milestone } : {}),
        ...(sprint ? { sprint } : {}),
        reason: input.reason ?? before?.reason ?? '',
        createdAt: new Date().toISOString()
      }
      durable.write({ type: 'place.put', place })
      return structuredClone(place)
    },
    listDecisions(membrane) {
      return [...state().decisions.values()]
        .filter((d) => membrane === undefined || d.membrane === membrane)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((d) => structuredClone(d))
    },
    getDecision(id) {
      const d = state().decisions.get(id)
      return d ? structuredClone(d) : null
    },
    putDecision(input) {
      const decision = reviveDecision(input)
      if (!decision) throw new Error('A decision needs an id, a membrane and a question')
      durable.write({ type: 'decision.put', decision })
      return structuredClone(decision)
    },
    listActions(membrane) {
      return [...state().actions.values()]
        .filter((a) => membrane === undefined || a.membrane === membrane)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((a) => structuredClone(a))
    },
    getAction(id) {
      const a = state().actions.get(id)
      return a ? structuredClone(a) : null
    },
    putAction(input) {
      const action = reviveAction(input)
      if (!action) throw new Error('An action needs an id, a membrane and a what')
      durable.write({ type: 'action.put', action })
      return structuredClone(action)
    },
    listGoals(membrane) {
      return [...state().goals.values()]
        .filter((g) => g.membrane === membrane)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((g) => structuredClone(g))
    },
    getGoal(id) {
      const g = state().goals.get(id)
      return g ? structuredClone(g) : null
    },
    putGoal(input) {
      const goal = reviveGoal(input)
      if (!goal) throw new Error('A goal needs an id, a membrane, an anchor and an intention source')
      durable.write({ type: 'goal.put', goal })
      return structuredClone(goal)
    },
    deleteGoal(id) {
      if (!state().goals.has(id)) return false
      durable.write({ type: 'goal.delete', id })
      return true
    },
    getAssessment(goalId) {
      let newest: GoalAssessment | undefined
      for (const a of state().assessments.values())
        if (a.goal === goalId && (!newest || newestFirst(a, newest) < 0)) newest = a
      return newest ? structuredClone(newest) : null
    },
    putAssessment(input) {
      const assessment = reviveAssessment(input)
      if (!assessment)
        throw new Error('An assessment needs an id, a goal, a membrane, a status, a state line and a state text')
      if (state().assessments.has(assessment.id))
        throw new Error(`Assessment ${assessment.id} already exists; a record is never replaced`)
      durable.write({ type: 'goalAssessment.put', assessment })
      return structuredClone(assessment)
    },
    listAssessments(membrane, query = {}) {
      const limit =
        query.limit && query.limit >= 1
          ? Math.min(Math.floor(query.limit), ASSESSMENT_MAX_LIMIT)
          : ASSESSMENT_DEFAULT_LIMIT
      return [...state().assessments.values()]
        .filter(
          (a) =>
            a.membrane === membrane &&
            (query.goal === undefined || a.goal === query.goal) &&
            (query.before === undefined || a.assessedAt < query.before)
        )
        .sort(newestFirst)
        .slice(0, limit)
        .map((a) => structuredClone(a))
    },
    status: durable.status,
    settled: durable.settled,
    sync: durable.sync,
    dispose: durable.dispose
  }
}
