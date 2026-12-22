// /api/scm: a scope's checkouts with their status, a checkout's changes, one file's diff, a branch graph.

import { Router, type Request, type Response } from 'express'
import type { ScmService } from './service.js'
import { ScmError } from './types.js'

function send(res: Response, run: () => Promise<unknown>): void {
  run().then(
    (body) => res.json(body),
    (err: unknown) => {
      if (err instanceof ScmError) {
        res.status(err.status).json({ error: err.message })
        return
      }
      console.error('[scm] request failed:', err)
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
    }
  )
}

/** A query value given once; a repeated one (`?a=1&a=2`) is bad input. */
function one(req: Request, name: string): unknown {
  const v = req.query[name]
  if (Array.isArray(v) || (v !== undefined && typeof v !== 'string')) {
    throw new ScmError(`${name} must be given once`, 400)
  }
  return v
}

export function createScmRoutes(scm: ScmService): Router {
  const router = Router()

  router.get('/status', (req, res) => {
    send(res, async () => {
      const scope = one(req, 'scope')
      if (typeof scope !== 'string' || !scope) throw new ScmError('scope is required (thread:<id> or org:<id>)', 400)
      return scm.status(scope)
    })
  })

  router.get('/:checkout/changes', (req, res) => {
    send(res, async () => scm.changes(String(req.params.checkout), one(req, 'against')))
  })

  // ?branch=<head>:<base> (repeat per branch): the commits from each branch tip back to its merge base.
  router.get('/:checkout/graph', (req, res) => {
    send(res, async () => scm.graph(String(req.params.checkout), req.query.branch))
  })

  router.get('/:checkout/diff', (req, res) => {
    send(res, async () => scm.diff(String(req.params.checkout), one(req, 'against'), one(req, 'file')))
  })

  return router
}
