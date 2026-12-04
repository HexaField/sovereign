// REST: /api/local-models. Long actions answer 202 at once; their progress
// arrives on the `local-models` WS channel and in GET's `operation`.

import express, { type Request, type Response, type Router } from 'express'
import { LocalModelError, type LocalModels } from './manager.js'

export function createLocalModelsRoutes(models: LocalModels): Router {
  const router = express.Router()
  const json = express.json({ limit: '16kb' })

  const handle = (fn: (req: Request, res: Response) => Promise<void> | void) => async (req: Request, res: Response) => {
    try {
      await fn(req, res)
    } catch (err) {
      if (err instanceof LocalModelError)
        res.status(err.status).json({ error: err.message, reasons: err.reasons, forceable: err.forceable })
      else res.status(500).json({ error: (err as Error).message })
    }
  }

  router.get(
    '/api/local-models',
    handle(async (_req, res) => void res.json(await models.state()))
  )

  router.post(
    '/api/local-models/servers/:id/start',
    json,
    handle(async (req, res) => {
      const { operation } = await models.start(String(req.params.id), { force: req.body?.force === true })
      res.status(202).json({ operation })
    })
  )

  router.post(
    '/api/local-models/servers/:id/stop',
    json,
    handle(async (req, res) => {
      const { operation, done } = await models.stop(String(req.params.id))
      await done
      const result = models.operation()
      if (result?.id === operation.id && result.phase === 'failed') res.status(500).json({ error: result.error })
      else res.json({ operation: result ?? operation })
    })
  )

  router.post(
    '/api/local-models/servers/:id/load',
    json,
    handle(async (req, res) => {
      if (typeof req.body?.model !== 'string') throw new LocalModelError('Choose a model.', 400)
      const { operation } = await models.load(String(req.params.id), {
        model: req.body.model,
        force: req.body.force === true
      })
      res.status(202).json({ operation })
    })
  )

  router.post(
    '/api/local-models/models',
    json,
    handle((req, res) => {
      const { key, file, label, ctx, basedOn } = req.body ?? {}
      const model = models.register({ key, file, label, ctx, basedOn: basedOn || undefined })
      res.status(201).json({ model })
    })
  )

  return router
}
