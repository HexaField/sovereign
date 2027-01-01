import { describe, it, expect } from 'vitest'
import { announcesNextStep, lastSentence } from './announcement.js'

// Lines from a real local-model thread (qwen4-35b-a3b): the last sentence of each reply.
describe('announcesNextStep', () => {
  it.each([
    "Cron set for 12:00. Recording the day's work in the daily note before ending the turn.",
    'The weekly sweep cron is up and running. Next up is the daily note — appending today’s work.',
    'One pass found and fixed a small over-claim (the oQ8e path phrasing). Committing:',
    'Three fixes from the review pass:',
    'The download is running. Checking the rate and reading the unit file to prepare the swap.',
    'Trying the Wayback Machine instead, and closing the browser.',
    'That means the directory itself does not exist. Let me verify it definitively.',
    'The state of the loop track is clear. Next up is the numbering of experiment #11.',
    'A timing inconsistency: A+B+D is 6 hours. Going to tighten up the cadence wording.',
    "At 10 MiB/s that is about 63 minutes. I'll install the skill hint, then set a one-shot cron.",
    'Now I’m going to update the plan — selected base, Phase 0, risks:',
    '**The API terms could not be read from this machine.** Recording the finding in the daily note.',
    'Prep for experiment #11 is done." Let me try grep with a better tool (Grep tool with a path filter).'
  ])('flags an announcement: %s', (text) => {
    expect(announcesNextStep(text)).toBe(true)
  })

  it.each([
    'Three fixes: a wrong failure attribution, an over-claim, and a contradictory sentence. No further simplifications found.',
    'Phase 0 is the next step whenever you want it started — it does hinge on the abliteration-first order, which is my recommendation.',
    'Say the word and Phase 0 starts with the disk check and download.',
    'Phase 0 of the domain coder still awaits your word. It is the critical path for both tracks.',
    'If you saw a specific claim, send me the link and I will check that one directly.',
    'Let me know if you want the longer version.',
    "I'll wait for your go-ahead before downloading.",
    'Nothing else is pending.',
    'Pending your decision on the base model.',
    'Running the evals again would take an hour.',
    'Should I start the download now?',
    'All 43 faults are gone and 16 of 17 pronouns are kept.',
    ''
  ])('leaves a report alone: %s', (text) => {
    expect(announcesNextStep(text)).toBe(false)
  })
})

describe('lastSentence', () => {
  it('takes the last sentence of the last line, markdown stripped', () => {
    expect(lastSentence('First line.\n\n- **Done.** Then `this` one.')).toBe('Then this one.')
    expect(lastSentence('He said "ok." Then left.')).toBe('Then left.')
  })
})
