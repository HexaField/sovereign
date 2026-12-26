// Goal-state feed — the shared types (plan: goal-state-feed.md §2).
//
// Sovereign stores no intention text. A goal names the source that holds its intention, and a reader reads that
// source when it shows the card. Two stored classes, split by who writes them:
//   GoalItem        a person writes it: what the goal is anchored to, where its intention lives, its target
//                   concepts and the person's drift verdict.
//   GoalAssessment  a model writes its text; the service adds the snapshot. One append-only record per assessment.
//                   It cannot hold an intention or a verdict.
// A root work stream has a card with no stored item. The script state (status, numbers, blockers) is computed
// when a goal is read and is never stored (`GoalView`).

import type { WorkNodeKind } from './forge.js'

export type GoalStatus = 'not_started' | 'on_track' | 'blocked' | 'drifted' | 'done' | 'paused'
export const GOAL_STATUSES: readonly GoalStatus[] = ['not_started', 'on_track', 'blocked', 'drifted', 'done', 'paused']

/**
 * The source that holds a goal's intention: a stream task's description (`stream`), a plan's `## Goal` section
 * (`plan`), a thread's first brief (`thread`) or a membrane's CONTEXT.md (`membrane`).
 */
export type GoalSourceKind = 'stream' | 'plan' | 'thread' | 'membrane'
export const GOAL_SOURCE_KINDS: readonly GoalSourceKind[] = ['stream', 'plan', 'thread', 'membrane']

/** Where an intention lives. `ref` is a task id, a plan key, a thread id or a membrane name. */
export interface GoalSource {
  kind: GoalSourceKind
  ref: string
}

/** What a goal card stands on. A root work stream, a pinned stream, or a pinned thread. */
export type GoalAnchorKind = 'stream' | 'thread'
export const GOAL_ANCHOR_KINDS: readonly GoalAnchorKind[] = ['stream', 'thread']

/** `ref` is a stream's task id or a thread id. */
export interface GoalAnchor {
  kind: GoalAnchorKind
  ref: string
}

/** What a goal waits on. `evidence` lists work-graph node ids. */
export interface GoalBlocker {
  text: string
  evidence: string[]
}

export interface GoalQuestion {
  text: string
  /** The open `Decision` the question comes from. */
  decisionId?: string
}

/** A link the state rests on: a work-graph node (its kind) or a decision. */
export interface GoalEvidence {
  kind: WorkNodeKind | 'decision'
  ref: string
  label: string
}

/** A model claims one of these. A person's verdict is a `GoalDriftVerdict`, not a drift level. */
export type GoalDriftLevel = 'none' | 'possible' | 'likely'
export const GOAL_DRIFT_LEVELS: readonly GoalDriftLevel[] = ['none', 'possible', 'likely']

export interface GoalDrift {
  level: GoalDriftLevel
  text: string
  evidence: string[]
}

export type GoalDriftVerdictLevel = 'confirmed' | 'dismissed'
export const GOAL_DRIFT_VERDICT_LEVELS: readonly GoalDriftVerdictLevel[] = ['confirmed', 'dismissed']

/** A person's verdict on drift. Only a person writes it. `basisHash` is the hash of the assessment the person judged. */
export interface GoalDriftVerdict {
  level: GoalDriftVerdictLevel
  at: string
  basisHash: string
}

/** How much of the goal's target concept set merged work changed: `changed` of `total` pages. */
export interface GoalConceptProgress {
  changed: number
  total: number
}

/** The fields a script computes from the goal tree each time a goal is read. They are never stored. */
export interface GoalScriptState {
  status: GoalStatus
  progressDone: number
  progressTotal: number
  progressBlocked: number
  /** Titles of the open leaves that matter most; five at most. */
  remaining: string[]
  blockers: GoalBlocker[]
  openQuestions: GoalQuestion[]
  evidence: GoalEvidence[]
  /** Set only when the goal has target concepts and the changed pages are known. */
  conceptProgress?: GoalConceptProgress
  /**
   * Hash of the concept-level facts only: the target concepts, the changed concept pages, the intention source
   * and the drift verdict. Leaf and PR state are not in it. The model assesses a goal again only when this hash
   * moves, so a PR state change alone never triggers it.
   */
  basisHash: string
}

/**
 * One stored goal item: `goal://<uuid>`, or `goal://stream/<task id>` for a root stream that a person set up.
 * It holds only what a person sets.
 */
export interface GoalItem {
  id: string
  membrane: string
  anchor: GoalAnchor
  /** Where the intention lives. Required. The goal service never writes this source. */
  intentionSource: GoalSource
  /** The parent goal's id. One parent at most. */
  parent?: string
  /** Concept page paths: the goal's target concept set. Either concept view (mental models or goals) can map to it. */
  targetConcepts: string[]
  driftVerdict?: GoalDriftVerdict
  /** The person who made the item. */
  createdBy: string
  createdAt: string
}

/**
 * What a model's pass leaves behind: one record per assessment. Records are append-only. The newest record of a
 * goal is its current assessment, and the older ones are its history. The model writes the text fields. The service
 * writes the rest: the id, the goal, the membrane, the title, the script-state snapshot and `basisHash`. The record
 * has no intention and no verdict field.
 */
export interface GoalAssessment {
  /** `goal-assessment://<uuid>`. */
  id: string
  /** The goal's id. Many assessments name one goal. */
  goal: string
  membrane: string
  /** The goal's display title when the service wrote the record. A later rename or unpin does not change it. */
  title: string
  /** The script state when the service wrote the record. The model never sends these four fields. */
  status: GoalStatus
  progressDone: number
  progressTotal: number
  progressBlocked: number
  /** 140 characters at most. */
  stateLine: string
  /** 600 characters at most. */
  stateText: string
  drift?: GoalDrift
  openQuestions: GoalQuestion[]
  blockers: GoalBlocker[]
  /** 0 to 1. */
  confidence: number
  /** The service sets it: `computeGoalState(facts).basisHash` of the facts it read. A different current hash means the assessment is behind. */
  basisHash: string
  assessedAt: string
}

/** A page of `listAssessments` holds this many records when `limit` is absent or below 1. */
export const ASSESSMENT_DEFAULT_LIMIT = 50
/** No page holds more than this many records. A larger `limit` is cut to it. */
export const ASSESSMENT_MAX_LIMIT = 200

/** What `listAssessments` filters on. Records come back newest first. */
export interface AssessmentQuery {
  /** Only the records of this goal. */
  goal?: string
  /** An exclusive `assessedAt` cursor: only records assessed before it. Pass the last record's `assessedAt` for the next page. */
  before?: string
  /** Page size. Default `ASSESSMENT_DEFAULT_LIMIT`, at most `ASSESSMENT_MAX_LIMIT`. */
  limit?: number
}

/**
 * What a reader sees: the item, the state computed from the facts now, and the assessment. A root stream with no
 * stored item has no `createdBy` or `createdAt`, and `stored` is false.
 */
export type GoalView = Omit<GoalItem, 'createdBy' | 'createdAt'> &
  Partial<Pick<GoalItem, 'createdBy' | 'createdAt'>> &
  GoalScriptState & {
    /** The stream's name; for a thread, its id. */
    title: string
    /** True when a stored item backs the card (pinned, or a person set something on a root stream). */
    stored: boolean
    assessment?: GoalAssessment
  }

/**
 * Who makes a goal write. Only `person` may write a `GoalItem`. In Sovereign the person actor is Josh, so this
 * check is also the check that only Josh confirms or dismisses drift. The server builds this marker from a
 * signed-in person's route; an agent tool never gets to.
 */
export type GoalActor = { source: 'person'; person: string } | { source: 'agent' | 'rethink' | 'script'; by: string }

/** The stored goal classes. The service owns the only writer. */
export interface GoalStore {
  listGoals(membrane: string): Promise<GoalItem[]>
  getGoal(id: string): Promise<GoalItem | undefined>
  /** Store an item whole: create, or replace the one with its id. */
  putGoal(goal: GoalItem): Promise<GoalItem>
  /** Remove an item; false when there is none. */
  deleteGoal(id: string): Promise<boolean>
  /** The goal's newest assessment: the latest `assessedAt`, then the greater `id`. */
  getAssessment(goalId: string): Promise<GoalAssessment | undefined>
  /** Append a record. It never replaces one: a record with a known id is refused. */
  putAssessment(assessment: GoalAssessment): Promise<GoalAssessment>
  /** The membrane's assessments, newest first (`assessedAt`, then `id`, both descending). */
  listAssessments(membrane: string, query?: AssessmentQuery): Promise<GoalAssessment[]>
}
