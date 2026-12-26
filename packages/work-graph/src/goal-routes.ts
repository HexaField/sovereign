// Goal feed REST routes — read-only (plan goal-state-feed.md §2.7).
//
//   GET  /api/goals?membrane=                          the cards, each with its intention and the Behind marker
//   GET  /api/goals/history?membrane=&goal=&before=&limit=   the Goals timeline: assessment records, newest first
//   GET  /api/goals/:id?membrane=                      one card (the id is URL-encoded: `goal://stream/<id>`)
//   POST /api/goals/refresh?membrane=                  wakes the trigger for the membrane, nothing else
//
// There is no write route. Sovereign has no signal that tells a person's request from an agent's, so no route may build
// a `GoalActor` of source `person`: pin, unpin, target concepts, drift verdict and the seen time wait for that.
// `refresh` is safe from any caller: a wake only starts a debounced pass, and a pass runs only goals that are Behind,
// inside `goals.tokenBudget`.

import { Router, type Application, type Request, type Response } from 'express'
import type { AssessmentQuery, GoalAssessment } from '@sovereign/core'
import type { GoalCard } from './goal-read.js'
import { GoalError } from './goal-service.js'

export type GoalAuth = (req: Request, res: Response, next: () => void) => void

export interface GoalRoutesDeps {
  /** `GoalService.history`. */
  history(membrane: string, query?: AssessmentQuery): Promise<GoalAssessment[]>
  /** The membrane's cards from `readGoalCards`: the same read as the job's. */
  cards(membrane: string): Promise<GoalCard[]>
  /** `GoalJob.wake`. */
  wake(membrane: string): void
}

const bad = (message: string) => new GoalError(message, 400)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined)

function membraneOf(req: Request): string {
  const m = str(req.query.membrane)
  if (!m) throw bad('membrane is required')
  return m
}

function fail(res: Response, err: unknown) {
  if (err instanceof GoalError) return res.status(err.status).json({ error: err.message })
  return res.status(500).json({ error: (err as Error)?.message ?? String(err) })
}

const handle =
  (fn: (req: Request) => unknown, status = 200) =>
  async (req: Request, res: Response) => {
    try {
      res.status(status).json(await fn(req))
    } catch (err) {
      fail(res, err)
    }
  }

export function createGoalRouter(deps: GoalRoutesDeps, requireAuth: GoalAuth): Router {
  const router = Router()

  router.get(
    '/api/goals',
    requireAuth,
    handle((req) => deps.cards(membraneOf(req)))
  )

  // Before `/:id`, or "history" would be read as a goal id.
  router.get(
    '/api/goals/history',
    requireAuth,
    handle((req) => {
      const membrane = membraneOf(req)
      const rawLimit = str(req.query.limit)
      const limit = rawLimit === undefined ? undefined : Number(rawLimit)
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1))
        throw bad('limit must be a whole number from 1')
      return deps.history(membrane, {
        ...(str(req.query.goal) ? { goal: str(req.query.goal) } : {}),
        ...(str(req.query.before) ? { before: str(req.query.before) } : {}),
        ...(limit !== undefined ? { limit } : {})
      })
    })
  )

  router.post(
    '/api/goals/refresh',
    requireAuth,
    handle((req) => {
      const membrane = membraneOf(req)
      deps.wake(membrane)
      return { membrane, queued: true }
    }, 202)
  )

  router.get(
    '/api/goals/:id',
    requireAuth,
    handle(async (req) => {
      const id = String(req.params.id)
      const card = (await deps.cards(membraneOf(req))).find((c) => c.id === id)
      if (!card) throw new GoalError(`no goal ${id}`, 404)
      return card
    })
  )

  return router
}

/** Mounts the goal routes only when the job exists (`goals.enabled` was true at boot). With no job it mounts nothing. */
export function mountGoalRoutes(
  app: Pick<Application, 'use'>,
  deps: GoalRoutesDeps | undefined,
  requireAuth: GoalAuth
) {
  if (deps) app.use(createGoalRouter(deps, requireAuth))
}
