import { changeMapReview } from '@sovereign/graphcoder-core'
import express, { Router, type NextFunction, type Request, type Response } from 'express'
import { UnknownRefError } from './concepts.js'
import { UnknownRepoError, type GraphcoderService } from './service.js'

/** A ref as a query parameter: present, and never something git would read as an option */
const isRef = (v: unknown): v is string => typeof v === 'string' && v !== '' && !v.startsWith('-') && !/\s/.test(v)

/** The largest PR description the change-map route takes */
const MAX_BODY_BYTES = 1024 * 1024

export function createGraphcoderRouter(
  service: GraphcoderService,
  requireAuth: (req: Request, res: Response, next: NextFunction) => void
): Router {
  const router = Router()

  router.get('/api/graphcoder/status', requireAuth, async (_req: Request, res: Response) => {
    try {
      res.json(await service.status())
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ?path=<absolute checkout path>, one of the repos /status lists
  router.get('/api/graphcoder/repos/stats', requireAuth, async (req: Request, res: Response) => {
    const repoPath = req.query.path
    if (typeof repoPath !== 'string' || repoPath === '') return res.status(400).json({ error: 'path is required' })
    try {
      res.json(await service.repoStats(repoPath))
    } catch (err) {
      if (err instanceof UnknownRepoError) return res.status(404).json({ error: err.message })
      res.status(500).json({ error: (err as Error).message })
    }
  })

  /** path, base and head from the query or a JSON body, or a 400 */
  const changeOf = (
    source: Record<string, unknown>,
    res: Response
  ): { path: string; base: string; head: string } | undefined => {
    const { path, base, head } = source
    if (typeof path !== 'string' || path === '') {
      res.status(400).json({ error: 'path is required' })
      return undefined
    }
    if (!isRef(base) || !isRef(head)) {
      res.status(400).json({ error: 'base and head must be git refs' })
      return undefined
    }
    return { path, base, head }
  }

  // ?path=&base=&head= — the structure of head against its merge base with base; computes on a cache miss
  router.get('/api/graphcoder/structure', requireAuth, async (req: Request, res: Response) => {
    const change = changeOf(req.query, res)
    if (!change) return
    try {
      res.json(await service.structureOf(change.path, change.base, change.head))
    } catch (err) {
      if (err instanceof UnknownRepoError) return res.status(404).json({ error: err.message })
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // The same, cache only: { state: 'ready', structure } | { state: 'computing' | 'none' } | { state: 'failed', error }
  router.get('/api/graphcoder/structure/cached', requireAuth, async (req: Request, res: Response) => {
    const change = changeOf(req.query, res)
    if (!change) return
    try {
      res.json(await service.cachedStructure(change.path, change.base, change.head))
    } catch (err) {
      if (err instanceof UnknownRepoError) return res.status(404).json({ error: err.message })
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ?path=&base=&head= — the text diff of head against its merge base with base, per file
  router.get('/api/graphcoder/patch', requireAuth, async (req: Request, res: Response) => {
    const change = changeOf(req.query, res)
    if (!change) return
    try {
      res.json(await service.patch(change.path, change.base, change.head))
    } catch (err) {
      if (err instanceof UnknownRepoError) return res.status(404).json({ error: err.message })
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // { path, base, head, body } — the change map of the PR description `body` against the cached structure's units;
  // 409 with the cache state ({ state: 'computing' | 'none' } | { state: 'failed', error }) while there is none
  router.post(
    '/api/graphcoder/change-map',
    requireAuth,
    express.json({ limit: MAX_BODY_BYTES }),
    async (req: Request, res: Response) => {
      const input: Record<string, unknown> = req.body ?? {}
      const change = changeOf(input, res)
      if (!change) return
      const { body } = input
      if (typeof body !== 'string') return res.status(400).json({ error: 'body must be a string' })
      // The host may have parsed the request already, under a larger limit
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) return res.status(413).json({ error: 'body is over 1 MB' })
      try {
        const cached = await service.cachedStructure(change.path, change.base, change.head)
        if (cached.state !== 'ready') return res.status(409).json(cached)
        res.json(changeMapReview(cached.structure.units, body))
      } catch (err) {
        if (err instanceof UnknownRepoError) return res.status(404).json({ error: err.message })
        res.status(500).json({ error: (err as Error).message })
      }
    }
  )

  // ?path=[&ref=] — the concept tree at ref (default the checkout's HEAD), mapped onto the code, with its checks
  router.get('/api/graphcoder/concepts', requireAuth, async (req: Request, res: Response) => {
    const { path, ref } = req.query
    if (typeof path !== 'string' || path === '') return res.status(400).json({ error: 'path is required' })
    if (ref !== undefined && !isRef(ref)) return res.status(400).json({ error: 'ref must be a git ref' })
    try {
      res.json(await service.concepts(path, ref))
    } catch (err) {
      if (err instanceof UnknownRepoError || err instanceof UnknownRefError)
        return res.status(404).json({ error: err.message })
      res.status(500).json({ error: (err as Error).message })
    }
  })

  return router
}
