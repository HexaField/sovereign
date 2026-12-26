// The GoalStore port (@sovereign/core goals.ts) over the Forge meta store: goal items and assessments persist
// in the `sovereign-forge` perspective like decisions do.

import type { GoalStore } from '@sovereign/core'
import type { ForgeMetaStore } from './meta.js'

export function createForgeGoalStore(meta: ForgeMetaStore): GoalStore {
  return {
    async listGoals(membrane) {
      return meta.listGoals(membrane)
    },
    async getGoal(id) {
      return meta.getGoal(id) ?? undefined
    },
    async putGoal(goal) {
      return meta.putGoal(goal)
    },
    async deleteGoal(id) {
      return meta.deleteGoal(id)
    },
    async getAssessment(goalId) {
      return meta.getAssessment(goalId) ?? undefined
    },
    async putAssessment(assessment) {
      return meta.putAssessment(assessment)
    },
    async listAssessments(membrane, query) {
      return meta.listAssessments(membrane, query)
    }
  }
}
