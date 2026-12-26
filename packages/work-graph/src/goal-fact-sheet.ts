// The fact sheet — the whole input of the goal-state model (plan goal-state-feed.md §4.2).
//
// A script builds it. The model reads nothing else, so a model cannot cite what it did not receive: every item that it
// may cite carries a stable `ref`, and `checkAssessmentOutput` (goal-output-check.ts) tests each cited ref against
// `factSheetRefs`. The sheet is a typed, plain object. `renderFactSheet` turns it into text, the same text for the
// same sheet. The model step (PR 4) sends that text as the prompt.
//
// Refs are the ids the rest of the system already uses: a work node id, a decision id, a concept page path, a child
// goal's anchor ref. The script blockers (`GoalView.blockers`) cite the same ids, so the model may repeat them.

import type { GoalConceptProgress, GoalSource, GoalStatus, GoalView, WorkNodeKind } from '@sovereign/core'
import type { GoalConcepts } from './goal-concepts.js'
import { driftCandidates, type DriftCandidate, type EmbeddingPort } from './goal-drift.js'
import type { IntentionReader } from './goal-source.js'

export interface FactSheet {
  goal: { id: string; title: string }
  /** The intention read live. Absent when the source holds no text. */
  intention?: { text: string; source: GoalSource; at?: string }
  /** The script's numbers. The model never writes them. */
  progress: { status: GoalStatus; done: number; total: number; blocked: number }
  /** The open leaves that matter most, with their refs; the blocked ones among them are marked. */
  openLeaves: Array<{ ref: string; kind: WorkNodeKind; title: string; blocked: boolean }>
  /** Open decisions that name the goal. */
  decisions: Array<{ ref: string; question: string }>
  /** Child cards. `ref` is the child's anchor ref, as in a script blocker's evidence. */
  children: Array<{ ref: string; title: string; status: GoalStatus; stateLine?: string }>
  /** Concept page paths. Each is its own ref. */
  targetConcepts: string[]
  changedConceptPages: string[]
  conceptProgress?: GoalConceptProgress
  driftCandidates: DriftCandidate[]
  /** The newest assessment's text, so that the model edits it instead of writing it again. */
  previousStateText?: string
}

export interface FactSheetInput {
  /** The goal as `GoalService.get` returns it. It holds the script state and the newest assessment. */
  goal: GoalView
  /** The goal's child cards, from the same read. */
  children: GoalView[]
  /** From `collectGoalConcepts`. */
  concepts: GoalConcepts
  /** Reads the intention source now. */
  intention: IntentionReader
  /** For the drift fallback. Without it only the concept signal runs. */
  embeddings?: EmbeddingPort
}

export async function buildFactSheet(input: FactSheetInput): Promise<FactSheet> {
  const { goal } = input
  const read = await input.intention.read(goal.intentionSource)
  const blocked = new Set(goal.blockers.flatMap((b) => b.evidence))
  const target = [...new Set(goal.targetConcepts)].sort()

  const candidates = await driftCandidates({
    prs: input.concepts.prs,
    target,
    intention: read?.text,
    embeddings: input.embeddings
  })

  return {
    goal: { id: goal.id, title: goal.title },
    ...(read ? { intention: { text: read.text, source: read.source, ...(read.at ? { at: read.at } : {}) } } : {}),
    progress: {
      status: goal.status,
      done: goal.progressDone,
      total: goal.progressTotal,
      blocked: goal.progressBlocked
    },
    openLeaves: goal.evidence
      .filter((e) => e.kind !== 'decision')
      .map((e) => ({ ref: e.ref, kind: e.kind as WorkNodeKind, title: e.label, blocked: blocked.has(e.ref) })),
    decisions: goal.openQuestions.filter((q) => q.decisionId).map((q) => ({ ref: q.decisionId!, question: q.text })),
    children: input.children.map((c) => ({
      ref: c.anchor.ref,
      title: c.title,
      status: c.status,
      ...(c.assessment?.stateLine ? { stateLine: c.assessment.stateLine } : {})
    })),
    targetConcepts: target,
    changedConceptPages: [...(input.concepts.changedPages ?? [])].sort(),
    ...(goal.conceptProgress ? { conceptProgress: goal.conceptProgress } : {}),
    driftCandidates: candidates,
    ...(goal.assessment?.stateText ? { previousStateText: goal.assessment.stateText } : {})
  }
}

/** Every ref that a model may cite. The output check tests its evidence against this set. */
export function factSheetRefs(sheet: FactSheet): ReadonlySet<string> {
  const refs = new Set<string>()
  for (const l of sheet.openLeaves) refs.add(l.ref)
  for (const d of sheet.decisions) refs.add(d.ref)
  for (const c of sheet.children) refs.add(c.ref)
  for (const p of sheet.targetConcepts) refs.add(p)
  for (const p of sheet.changedConceptPages) refs.add(p)
  for (const c of sheet.driftCandidates) {
    refs.add(c.ref)
    for (const p of c.outside) refs.add(p)
  }
  return refs
}

const list = <T>(items: T[], line: (item: T) => string, none: string): string =>
  items.length ? items.map(line).join('\n') : none

/** The sheet as prompt text. Same sheet, same text. Each citable item shows its ref in square brackets. */
export function renderFactSheet(sheet: FactSheet): string {
  const p = sheet.progress
  const sections: string[] = [
    `Goal: ${sheet.goal.title}`,
    `Intention${sheet.intention ? ` (from ${sheet.intention.source.kind} ${sheet.intention.source.ref})` : ''}:\n${
      sheet.intention ? sheet.intention.text : 'The source holds no intention text.'
    }`,
    `Progress: ${p.done} of ${p.total} done, ${p.blocked} blocked. Status: ${p.status}.`,
    `Open leaves:\n${list(sheet.openLeaves, (l) => `- [${l.ref}] ${l.title}${l.blocked ? ' (blocked)' : ''}`, 'None.')}`,
    `Open decisions:\n${list(sheet.decisions, (d) => `- [${d.ref}] ${d.question}`, 'None.')}`,
    `Sub-goals:\n${list(
      sheet.children,
      (c) => `- [${c.ref}] ${c.title}: ${c.status}${c.stateLine ? `. ${c.stateLine}` : ''}`,
      'None.'
    )}`,
    `Target concepts:\n${list(sheet.targetConcepts, (c) => `- [${c}]`, 'None set.')}`,
    `Concept pages that merged work changed:\n${list(sheet.changedConceptPages, (c) => `- [${c}]`, 'None known.')}${
      sheet.conceptProgress
        ? `\nTarget pages changed: ${sheet.conceptProgress.changed} of ${sheet.conceptProgress.total}.`
        : ''
    }`,
    `Drift candidates (merged work that may sit away from the goal):\n${list(
      sheet.driftCandidates,
      (c) =>
        `- [${c.ref}] ${c.title}: ` +
        (c.signal === 'concepts'
          ? `${c.outside.map((o) => `[${o}]`).join(' ')} lie outside the target concepts`
          : `title matches the intention weakly (similarity ${c.similarity?.toFixed(2)})`),
      'None.'
    )}`,
    `Previous state text:\n${sheet.previousStateText ?? 'None. Write the first one.'}`
  ]
  return sections.join('\n\n')
}
