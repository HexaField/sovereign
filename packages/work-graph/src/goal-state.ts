// Goal state computed by a script — pure functions over the goal tree (plan goal-state-feed.md §2.5, §4).
// No model, no store, no clock: the same facts in give the same state and the same `basisHash`. The service
// calls this each time a goal is read, so no state is stored.
// The numbers (done, total, blocked) come from `streamLeaves`, the one place that counts a stream's leaves.

import { createHash } from 'node:crypto'
import type {
  Decision,
  ForgeGraph,
  GoalAnchor,
  GoalAssessment,
  GoalBlocker,
  GoalEvidence,
  GoalItem,
  GoalScriptState,
  GoalStatus,
  WorkNode
} from '@sovereign/core'
import { streamLeaves, type StreamLeaves } from './tree.js'

/** The open leaves a card lists, at most. */
export const REMAINING_LIMIT = 5

/** What a reader passes in with each read: the membrane's graph and decisions, and the changed concept pages. */
export interface GoalReadFacts {
  /** The membrane's graph. It must hold every leaf of the goal's stream: a window that cuts leaves gives wrong numbers. */
  graph: Pick<ForgeGraph, 'nodes' | 'edges' | 'workstreams'>
  /** The membrane's decisions. Open ones that name the goal are its open questions. */
  decisions: Decision[]
  /**
   * Concept pages that merged work under the goal changed. Filled by the synthesis step from GraphCoder's concept
   * impact; the goal tree does not carry it. Absent: no concept data, so no concept progress.
   */
  changedConceptPages?: ReadonlySet<string>
  /**
   * The intention text of each goal, read live now (goal id → text). `basisHash` covers it, so an edit to the text
   * makes the goal Behind. Absent for a goal: its source held no text, or the reader did not run.
   */
  intentionTexts?: ReadonlyMap<string, string>
}

export interface GoalFacts extends GoalReadFacts {
  goal: Pick<GoalItem, 'id' | 'anchor' | 'intentionSource' | 'targetConcepts' | 'driftVerdict'>
  /** The goal's child items with their computed status: it feeds the parent roll-up. */
  children: Array<{ id: string; anchor: GoalAnchor; status: GoalStatus }>
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/** Open leaves first that can move, then the oldest. */
function remainingOrder(blocked: Set<string>) {
  return (a: WorkNode, b: WorkNode) =>
    Number(blocked.has(a.id)) - Number(blocked.has(b.id)) || a.createdAt.localeCompare(b.createdAt) || byId(a, b)
}

function waitingOn(leaf: WorkNode, nodes: Map<string, WorkNode>, edges: ForgeGraph['edges']): WorkNode | undefined {
  const targets = edges
    .filter((e) => e.from === leaf.id && (e.kind === 'base' || e.kind === 'depends-on'))
    .map((e) => nodes.get(e.to))
    .filter((n): n is WorkNode => !!n)
    .sort(byId)
  return targets[0]
}

function statusOf(
  s: Pick<GoalScriptState, 'progressDone' | 'progressTotal' | 'progressBlocked'>,
  paused: boolean,
  driftConfirmed: boolean,
  childStatuses: GoalStatus[]
): GoalStatus {
  if (s.progressTotal === 0) return 'not_started'
  if (s.progressDone === s.progressTotal && childStatuses.every((c) => c === 'done')) return 'done'
  if (paused) return 'paused'
  if (driftConfirmed) return 'drifted'
  if (s.progressBlocked > 0 || childStatuses.includes('blocked')) return 'blocked'
  return 'on_track'
}

const NO_LEAVES: StreamLeaves = { done: [], open: [], blocked: [] }

/**
 * The script-owned state of one goal (plan §4). Rules:
 *  - no leaves: `not_started`. A thread anchor has no stream, so it has no leaves. A pinned stream that left the
 *    graph has none either;
 *  - every leaf done and every child item done: `done` (the parent roll-up, §2.5);
 *  - the stream paused: `paused`; a person confirmed drift (`driftVerdict`): `drifted`;
 *  - an open leaf blocked, or a child item blocked: `blocked`; otherwise `on_track`.
 * A sub-goal that is blocked adds one blocker line that names how many.
 *
 * `basisHash` covers concept-level facts only: the target concepts, the changed concept pages, the intention
 * source, a hash of the intention text and the drift verdict. It leaves out leaf, PR and decision state on purpose. The model assesses a goal
 * again when a mental-model event changes this hash, not when a PR changes state.
 */
export function computeGoalState(facts: GoalFacts): GoalScriptState {
  const { goal, graph } = facts
  const stream = goal.anchor.kind === 'stream' ? graph.workstreams.find((s) => s.id === goal.anchor.ref) : undefined
  const leaves = (stream && streamLeaves(graph.workstreams, graph.nodes, graph.edges).get(stream.id)) || NO_LEAVES
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]))
  const blocked = new Set(leaves.blocked.map((n) => n.id))

  const remaining = [...leaves.open].sort(remainingOrder(blocked)).slice(0, REMAINING_LIMIT)
  const blockers: GoalBlocker[] = [...leaves.blocked].sort(byId).map((leaf) => {
    const target = waitingOn(leaf, nodes, graph.edges)
    return target
      ? { text: `${leaf.title} is waiting on ${target.title}`, evidence: [leaf.id, target.id] }
      : { text: `${leaf.title} is blocked`, evidence: [leaf.id] }
  })
  const blockedKids = facts.children.filter((c) => c.status === 'blocked').sort(byId)
  if (blockedKids.length)
    blockers.push({
      text: `${blockedKids.length} sub-goal${blockedKids.length === 1 ? '' : 's'} blocked`,
      evidence: blockedKids.map((c) => c.anchor.ref)
    })

  const questions = facts.decisions
    .filter(
      (d) =>
        d.status === 'open' &&
        d.source?.kind === 'node' &&
        (d.source.ref === goal.anchor.ref || d.source.ref === goal.id)
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || byId(a, b))

  const evidence: GoalEvidence[] = []
  const seen = new Set<string>()
  for (const n of [...remaining, ...[...leaves.blocked].sort(byId)]) {
    if (seen.has(n.id)) continue
    seen.add(n.id)
    evidence.push({ kind: n.kind, ref: n.id, label: n.title })
  }
  for (const d of questions) evidence.push({ kind: 'decision', ref: d.id, label: d.question })

  const target = [...new Set(goal.targetConcepts)].sort()
  const changedPages = [...(facts.changedConceptPages ?? [])].sort()
  const conceptProgress =
    target.length && facts.changedConceptPages
      ? { changed: target.filter((p) => facts.changedConceptPages!.has(p)).length, total: target.length }
      : undefined

  const numbers = {
    progressDone: leaves.done.length,
    progressTotal: leaves.done.length + leaves.open.length,
    progressBlocked: leaves.blocked.length
  }
  const status = statusOf(
    numbers,
    stream?.status === 'paused',
    goal.driftVerdict?.level === 'confirmed',
    facts.children.map((c) => c.status)
  )

  const basis = {
    target,
    changedPages,
    source: [goal.intentionSource.kind, goal.intentionSource.ref],
    intention: facts.intentionTexts?.has(goal.id)
      ? createHash('sha256').update(facts.intentionTexts.get(goal.id)!).digest('hex')
      : null,
    verdict: goal.driftVerdict?.level ?? null
  }
  const basisHash = createHash('sha256').update(JSON.stringify(basis)).digest('hex')

  return {
    status,
    ...numbers,
    remaining: remaining.map((n) => n.title),
    blockers,
    openQuestions: questions.map((d) => ({ text: d.question, decisionId: d.id })),
    evidence,
    ...(conceptProgress ? { conceptProgress } : {}),
    basisHash
  }
}

export interface GoalMarkers {
  /** The assessment was made from other facts than the current ones, or there is none: a model refresh is due. */
  behind: boolean
}

/** The Behind marker (plan §4). `currentHash` is the `basisHash` of the facts now. There is no Stale marker. */
export function goalMarkers(input: {
  assessment?: Pick<GoalAssessment, 'basisHash'>
  currentHash: string
}): GoalMarkers {
  return { behind: input.assessment?.basisHash !== input.currentHash }
}
