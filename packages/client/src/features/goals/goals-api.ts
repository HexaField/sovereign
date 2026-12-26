// The goal feed's reads: cards, history and whether the server has the routes at all.
// The routes exist only when `goals.enabled` is true; without it the server answers 404 and the client hides the
// Goals tab and the Timeline toggle.

import { createSignal } from 'solid-js'
import type { GoalAssessment } from '@sovereign/core'
import { apiFetch } from '../../lib/api.js'
import type { Goal } from './goal-model.js'

async function read<T>(path: string): Promise<T> {
  const res = await apiFetch(path)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as T
}

const q = (params: Record<string, string | number | undefined>): string => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined) p.set(k, String(v))
  return p.toString()
}

export const fetchGoals = (membrane: string): Promise<Goal[]> => read(`/api/goals?${q({ membrane })}`)

export const fetchGoalHistory = (
  membrane: string,
  opts: { goal?: string; before?: string; limit?: number } = {}
): Promise<GoalAssessment[]> => read(`/api/goals/history?${q({ membrane, ...opts })}`)

// ── Are the routes there? ──

const [available, setAvailable] = createSignal<boolean | undefined>(undefined)
let probing: Promise<void> | undefined

/** True once the server has the goal routes, false once it has not, undefined until the first answer. */
export const goalsAvailable = available

/**
 * Asks once. `GET /api/goals` with no project answers 400 where the routes exist and 404 where they do not (the
 * SPA fallback never answers an /api path). A failed request leaves the answer open, so the next call asks again.
 */
export function probeGoals(): Promise<void> {
  if (available() !== undefined) return Promise.resolve()
  probing ??= (async () => {
    try {
      const res = await apiFetch('/api/goals')
      setAvailable(res.status !== 404 && res.status < 500)
    } catch {
      /* offline: stay unknown */
    } finally {
      probing = undefined
    }
  })()
  return probing
}

/** For tests: forget the answer. */
export const resetGoalsProbe = (): void => {
  setAvailable(undefined)
  probing = undefined
}
