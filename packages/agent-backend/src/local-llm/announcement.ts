// Announced-but-not-done: a local model often ends a tool turn on a line that
// names its next action ("Committing:", "Next up is the daily note — appending
// today's work.") and then stops, because the loop ends on the first reply
// with no tool call. `announcesNextStep` is the deterministic check the tool
// loop uses to send one in-band note and let the model go on.

/** The in-band user-role note sent once per turn after an announced step. */
export const ANNOUNCEMENT_NUDGE =
  'You announced a next step but did not call a tool. Continue the work, or give the final answer if it is done.'

/** Sentence openers that name the model's own next action. */
const ANNOUNCE_OPENER =
  /^(?:I['’]ll|I will|I['’]m going to|I am going to|Going to|Let me|Let['’]s|Next up\b|Next,? I\b|Now,? (?:I['’]ll|I will|let me|let['’]s|I['’]m going to|to)\b|First,? (?:I['’]ll|let me)\b)/i

/** Openers that end a turn politely rather than announce work. */
const CLOSING_OPENER =
  /^(?:I['’]ll|I will|Let me|Let['’]s)\s+(?:know|wait|hold|stand|stop|pause|leave|keep (?:it|this) there)\b/i

/** Capitalised words ending in -ing that are not an action ("Nothing", "During"). */
const NOT_GERUND = new Set([
  'nothing',
  'something',
  'everything',
  'anything',
  'thing',
  'during',
  'pending',
  'remaining',
  'morning',
  'evening',
  'according',
  'regarding',
  'including',
  'missing',
  'outstanding',
  'bring',
  'string',
  'king',
  'ring',
  'spring',
  'sing',
  'wing',
  'swing',
  'sting'
])

/** A finite verb: a sentence with one is a statement, not a bare "Recording the note." */
const FINITE_AUX =
  /\b(?:is|are|was|were|has|have|had|did|does|do|would|could|should|can|will|won['’]t|may|might|must|needs?|seems?|looks?|stays?|remains?)\b/i

/** The last sentence of `text`: last non-empty line, markdown stripped, last sentence on it. */
export function lastSentence(text: string): string {
  const lines = text
    .trim()
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const line = (lines[lines.length - 1] ?? '').replace(/[*_`]/g, '')
  // A sentence ends at . ! or ?, optionally followed by a closing quote or bracket.
  const sentences = line.split(/(?<=[.!?]["'”’)\]]*)\s+(?=\S)/).filter((s) => s.trim())
  const last = sentences[sentences.length - 1] ?? ''
  return last.replace(/^[-*>#\d.)\s]+/, '').trim()
}

/** True when a reply's last sentence announces an action instead of reporting a result. */
export function announcesNextStep(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  // "Committing:" / "Applying the fixes:" — a colon at the very end introduces what never came.
  if (trimmed.endsWith(':')) return true
  const s = lastSentence(trimmed)
  if (!s || s.endsWith('?')) return false
  if (CLOSING_OPENER.test(s)) return false
  if (ANNOUNCE_OPENER.test(s)) return true
  // A bare gerund clause: "Recording the day's work in the daily note before ending the turn."
  const gerund = /^([A-Z][a-z]+ing)\b/.exec(s)
  if (gerund && !NOT_GERUND.has(gerund[1].toLowerCase()) && !FINITE_AUX.test(s)) return true
  return false
}
