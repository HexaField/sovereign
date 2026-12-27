import { describe, expect, it } from 'vitest'
import {
  checkAssessmentOutput,
  EVENT_LIST_BULLET_LINES,
  EVENT_LIST_DATES,
  EVENT_LIST_REFERENCES,
  MIN_CONFIDENCE
} from './goal-output-check.js'
import type { FactSheet } from './goal-fact-sheet.js'

const sheet: FactSheet = {
  goal: { id: 'goal://g', title: 'Login' },
  progress: { status: 'on_track', done: 1, total: 3, blocked: 0 },
  openLeaves: [{ ref: 'leaf-1', kind: 'change', title: 'Leaf', blocked: false }],
  decisions: [{ ref: 'dec-1', question: 'Which?' }],
  children: [{ ref: 'kid', title: 'Kid', status: 'on_track' }],
  targetConcepts: ['auth'],
  changedConceptPages: ['billing'],
  driftCandidates: [{ ref: 'pr-9', title: 'PR 9', signal: 'concepts', outside: ['billing'], share: 1 }]
}

const good = {
  stateLine: 'Sign-in works. Billing came in.',
  stateText: 'Sign-in works for email accounts. Work has begun on billing, which the goal does not name.',
  drift: { level: 'possible', text: 'Billing work', evidence: ['pr-9', 'billing'] },
  openQuestions: [{ text: 'Which?', decisionId: 'dec-1' }],
  blockers: [{ text: 'Waits', evidence: ['leaf-1'] }],
  confidence: 0.8
}
const withText = (stateText: string) => ({ ...good, stateText })
const codes = (r: ReturnType<typeof checkAssessmentOutput>) => (r.ok ? [] : r.reasons.map((x) => x.code))

describe('checkAssessmentOutput', () => {
  it('accepts an output that cites only refs in the sheet', () => {
    expect(checkAssessmentOutput(good, sheet)).toEqual({ ok: true })
  })

  describe('evidence', () => {
    it('rejects a drift evidence ref that is not in the sheet', () => {
      const r = checkAssessmentOutput({ ...good, drift: { ...good.drift, evidence: ['pr-9', 'invented'] } }, sheet)
      expect(codes(r)).toEqual(['unknown-evidence'])
      expect(!r.ok && r.reasons[0]!.message).toContain('invented')
    })
    it('rejects a blocker evidence ref that is not in the sheet', () => {
      const r = checkAssessmentOutput({ ...good, blockers: [{ text: 'x', evidence: ['nope'] }] }, sheet)
      expect(codes(r)).toEqual(['unknown-evidence'])
    })
    it('rejects a decision id that is not in the sheet', () => {
      const r = checkAssessmentOutput({ ...good, openQuestions: [{ text: 'x', decisionId: 'dec-9' }] }, sheet)
      expect(codes(r)).toEqual(['unknown-evidence'])
    })
    it('ignores a blank decision id and blank evidence refs: the model writes "" for none', () => {
      const r = checkAssessmentOutput(
        {
          ...good,
          drift: { level: 'none', text: '', evidence: [''] },
          openQuestions: [{ text: 'What is it for?', decisionId: '' }],
          blockers: [{ text: 'x', evidence: ['  ', 'leaf-1'] }]
        },
        sheet
      )
      expect(r).toEqual({ ok: true })
    })
    it('accepts a child ref and a target concept', () => {
      const r = checkAssessmentOutput({ ...good, blockers: [{ text: 'x', evidence: ['kid', 'auth'] }] }, sheet)
      expect(r.ok).toBe(true)
    })
    it('accepts an output with no drift and no blockers', () => {
      expect(checkAssessmentOutput({ ...good, drift: undefined, blockers: [] }, sheet).ok).toBe(true)
    })
  })

  describe('state, not an event list', () => {
    const bullets = (n: number) => Array.from({ length: n }, (_, i) => `- change ${i}`).join('\n')

    it(`rejects ${EVENT_LIST_BULLET_LINES} bullet lines and accepts one fewer`, () => {
      expect(codes(checkAssessmentOutput(withText(bullets(EVENT_LIST_BULLET_LINES)), sheet))).toEqual(['event-list'])
      expect(checkAssessmentOutput(withText(bullets(EVENT_LIST_BULLET_LINES - 1)), sheet).ok).toBe(true)
    })
    it('counts numbered and star bullets as bullets', () => {
      expect(codes(checkAssessmentOutput(withText('1. a\n2) b\n* c'), sheet))).toEqual(['event-list'])
    })
    it('does not count a hyphen inside a sentence as a bullet', () => {
      expect(
        checkAssessmentOutput(withText('Sign-in works.\nA well-known gap remains.\nA third line.'), sheet).ok
      ).toBe(true)
    })

    it(`rejects ${EVENT_LIST_REFERENCES} distinct PR or issue numbers and accepts one fewer`, () => {
      expect(codes(checkAssessmentOutput(withText('Done in #12 and #15.'), sheet))).toEqual(['event-list'])
      expect(checkAssessmentOutput(withText('Done in #12.'), sheet).ok).toBe(true)
    })
    it('counts the same number once', () => {
      expect(checkAssessmentOutput(withText('Done in #12, so #12 is closed.'), sheet).ok).toBe(true)
    })

    it(`rejects ${EVENT_LIST_DATES} dates and accepts one fewer`, () => {
      expect(codes(checkAssessmentOutput(withText('Began on 2026-10-01 and paused 2026-11-02.'), sheet))).toEqual([
        'event-list'
      ])
      expect(checkAssessmentOutput(withText('Began on 2026-10-01.'), sheet).ok).toBe(true)
    })
    it('finds dates written in words and with slashes', () => {
      expect(codes(checkAssessmentOutput(withText('Merged 26 Dec 2026, then Oct 3.'), sheet))).toEqual(['event-list'])
      expect(codes(checkAssessmentOutput(withText('From 3/10/2026 to 4/10/2026.'), sheet))).toEqual(['event-list'])
    })
    it('does not read the verb "may" as a date', () => {
      expect(checkAssessmentOutput(withText('Work may 2 teams.'), sheet).ok).toBe(true)
    })
    it('rejects five dated PR lines', () => {
      const text = [1, 2, 3, 4, 5].map((n) => `- 2026-10-0${n}: PR #${n} merged`).join('\n')
      // All three limits are passed: one reason for each.
      expect(codes(checkAssessmentOutput(withText(text), sheet))).toEqual(['event-list', 'event-list', 'event-list'])
    })
  })

  describe('confidence', () => {
    it(`treats a value below ${MIN_CONFIDENCE} as unsure and accepts the limit`, () => {
      expect(MIN_CONFIDENCE).toBe(0.6)
      expect(codes(checkAssessmentOutput({ ...good, confidence: 0.59 }, sheet))).toEqual(['unsure'])
      expect(checkAssessmentOutput({ ...good, confidence: 0.6 }, sheet).ok).toBe(true)
    })
    it('reports all failed checks together', () => {
      const r = checkAssessmentOutput(
        { ...withText('Done in #1 and #2.'), confidence: 0.1, blockers: [{ text: 'x', evidence: ['z'] }] },
        sheet
      )
      expect(codes(r).sort()).toEqual(['event-list', 'unknown-evidence', 'unsure'])
    })
  })

  it('leaves shape and length errors to writeAssessment: odd input does not throw here', () => {
    for (const odd of [
      null,
      'text',
      3,
      [],
      {},
      { stateText: 5, drift: 'x', blockers: 'y', confidence: 'z', openQuestions: 1 }
    ])
      expect(() => checkAssessmentOutput(odd, sheet)).not.toThrow()
    expect(checkAssessmentOutput({}, sheet).ok).toBe(true)
  })
})
