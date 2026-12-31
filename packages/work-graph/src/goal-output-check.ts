// Output check for a goal assessment (plan goal-state-feed.md §4.2, §4.4, §4.5). Pure: no store, no clock, no model.
//
// Where it runs: before `GoalService.writeAssessment`, in the job that holds both the model output and the fact sheet
// (PR 4). It does not run inside `writeAssessment`. That method is the guard: it knows keys and shapes, not the fact
// sheet, and a sheet argument would give the guard a second concept. The job already has the sheet, so one more call
// there costs nothing. The check does not repeat the key, shape or length checks of `writeAssessment`: odd input
// passes here, and `writeAssessment` answers 400 for it.
//
// A failed check means the job writes no record. The previous assessment stays the newest. An `unsure` reason
// is not an error: the card shows "Not sure yet" and keeps the previous prose.

import { factSheetRefs, type FactSheet } from './goal-fact-sheet.js'

/** A `confidence` below this is "unsure" (plan §4.5, proposed value). */
export const MIN_CONFIDENCE = 0.6

// A `stateText` that reaches any of these limits reads as an event list. Each limit is the smallest count that is a list.
/** Bullet lines (`-`, `*`, `•`, `1.`, `1)`) in `stateText`. */
export const EVENT_LIST_BULLET_LINES = 3
/** Distinct PR or issue numbers (`#123`) in `stateText`. */
export const EVENT_LIST_REFERENCES = 2
/** Distinct dates in `stateText`. */
export const EVENT_LIST_DATES = 2

export type OutputFailureCode = 'unknown-evidence' | 'event-list' | 'unsure'

export interface OutputFailure {
  code: OutputFailureCode
  message: string
}

export type OutputCheck = { ok: true } | { ok: false; reasons: OutputFailure[] }

const MONTH = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?'
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+\S/
const REFERENCE = /(?<![\w&])#(\d+)\b/g
const DATE = new RegExp(
  [
    '\\b\\d{4}-\\d{2}-\\d{2}\\b', // 2026-10-01
    '\\b\\d{1,2}/\\d{1,2}/\\d{2,4}\\b', // 3/10/2026
    `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}(?:\\s+\\d{4})?`, // 26 Dec 2026
    `\\b${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s+\\d{4})?` // Oct 3, Dec 26 2026
  ].join('|'),
  'g'
)

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
// A blank string is no ref: a model writes "" for "none" (`decisionId: ""`, `evidence: [""]`), and it cites nothing.
const isRef = (s: unknown): s is string => typeof s === 'string' && s.trim() !== ''
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isRef) : [])

function eventListReasons(text: string): OutputFailure[] {
  const out: OutputFailure[] = []
  const bullets = text.split(/\r?\n/).filter((l) => BULLET.test(l)).length
  if (bullets >= EVENT_LIST_BULLET_LINES)
    out.push({ code: 'event-list', message: `stateText has ${bullets} bullet lines: write a state, not a list` })
  const refs = new Set([...text.matchAll(REFERENCE)].map((m) => m[1]))
  if (refs.size >= EVENT_LIST_REFERENCES)
    out.push({
      code: 'event-list',
      message: `stateText names ${refs.size} PR or issue numbers: write a state, not events`
    })
  const dates = new Set([...text.matchAll(DATE)].map((m) => m[0].toLowerCase()))
  if (dates.size >= EVENT_LIST_DATES)
    out.push({ code: 'event-list', message: `stateText holds ${dates.size} dates: write a state, not events` })
  return out
}

/** Checks a model's assessment output against the fact sheet it was given. */
export function checkAssessmentOutput(output: unknown, sheet: FactSheet): OutputCheck {
  const reasons: OutputFailure[] = []
  if (!isObject(output)) return { ok: true }
  const known = factSheetRefs(sheet)

  const cited: string[] = []
  if (isObject(output.drift)) cited.push(...strings(output.drift.evidence))
  if (Array.isArray(output.blockers))
    for (const b of output.blockers) if (isObject(b)) cited.push(...strings(b.evidence))
  if (Array.isArray(output.openQuestions))
    for (const q of output.openQuestions) if (isObject(q) && isRef(q.decisionId)) cited.push(q.decisionId)
  const unknown = [...new Set(cited.filter((r) => !known.has(r)))]
  if (unknown.length)
    reasons.push({ code: 'unknown-evidence', message: `evidence not in the fact sheet: ${unknown.join(', ')}` })

  if (typeof output.stateText === 'string') reasons.push(...eventListReasons(output.stateText))

  if (typeof output.confidence === 'number' && output.confidence < MIN_CONFIDENCE)
    reasons.push({ code: 'unsure', message: `confidence ${output.confidence} is below ${MIN_CONFIDENCE}` })

  return reasons.length ? { ok: false, reasons } : { ok: true }
}
