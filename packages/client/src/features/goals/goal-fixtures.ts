// Goal cards and assessment records for the goal feed's tests.

import type { GoalAssessment } from '@sovereign/core'
import type { Goal } from './goal-model.js'

export const assessment = (over: Partial<GoalAssessment> = {}): GoalAssessment => ({
  id: 'goal-assessment://a1',
  goal: 'goal://stream/g1',
  membrane: 'acme',
  title: 'Ship sync',
  status: 'on_track',
  progressDone: 0,
  progressTotal: 0,
  progressBlocked: 0,
  stateLine: '',
  stateText: '',
  openQuestions: [],
  blockers: [],
  confidence: 0.9,
  basisHash: 'h',
  assessedAt: '2026-12-01T10:00:00Z',
  ...over
})

export const goal = (over: Partial<Goal> = {}): Goal => ({
  id: 'goal://stream/g1',
  membrane: 'acme',
  anchor: { kind: 'stream', ref: 'g1' },
  intentionSource: { kind: 'stream', ref: 'g1' },
  targetConcepts: [],
  title: 'Ship sync',
  stored: false,
  status: 'on_track',
  progressDone: 0,
  progressTotal: 0,
  progressBlocked: 0,
  remaining: [],
  blockers: [],
  openQuestions: [],
  evidence: [],
  basisHash: 'h',
  behind: false,
  ...over
})
