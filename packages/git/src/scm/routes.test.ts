import fs from 'node:fs'
import path from 'node:path'
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createScmRoutes } from './routes.js'
import { createScmService } from './service.js'
import { checkoutIdOf } from './types.js'
import { initRepo, tempDir, write } from './test-repos.js'

let root: string
let app: express.Express
let repo: string

beforeEach(() => {
  root = tempDir()
  repo = initRepo(path.join(root, 'app'))
  const scm = createScmService({
    threadRepos: (id) => (id === 't1' ? [repo] : undefined),
    orgProjects: (id) => (id === 'o1' ? [repo] : undefined),
    roots: () => [root]
  })
  app = express()
  app.use('/api/scm', createScmRoutes(scm))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('/api/scm routes', () => {
  it('GET /status returns the scope checkouts', async () => {
    const res = await request(app).get('/api/scm/status').query({ scope: 'org:o1' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ scope: 'org:o1', checkouts: [{ id: checkoutIdOf(repo), branch: 'main' }] })
  })

  it('GET /status answers 400 without a scope and 404 for an unknown one', async () => {
    expect((await request(app).get('/api/scm/status')).status).toBe(400)
    const bad = await request(app).get('/api/scm/status?scope=org:o1&scope=org:o2')
    expect(bad.status).toBe(400)
    const unknown = await request(app).get('/api/scm/status').query({ scope: 'thread:zz' })
    expect(unknown.status).toBe(404)
    expect(unknown.body).toEqual({ error: 'unknown scope: thread:zz' })
  })

  it('GET /:checkout/changes and /:checkout/diff', async () => {
    write(repo, 'a.txt', 'one\n-- two\nthree\n')
    const id = checkoutIdOf(repo)
    const changes = await request(app).get(`/api/scm/${id}/changes`).query({ against: 'uncommitted' })
    expect(changes.status).toBe(200)
    expect(changes.body).toEqual({
      checkout: id,
      against: 'uncommitted',
      changes: [{ path: 'a.txt', status: 'modified', staged: false, additions: 1, deletions: 1 }]
    })
    const diff = await request(app).get(`/api/scm/${id}/diff`).query({ against: 'uncommitted', file: 'a.txt' })
    expect(diff.status).toBe(200)
    expect(diff.body.hunks[0].lines).toEqual([' one', '-two', '+-- two', ' three'])
  })

  it('answers 404 for an unknown checkout and 400 for bad input', async () => {
    const unknown = await request(app).get(`/api/scm/${checkoutIdOf('/nowhere')}/changes`)
    expect(unknown.status).toBe(404)
    expect(unknown.body.error).toMatch(/unknown checkout/)
    const id = checkoutIdOf(repo)
    expect((await request(app).get(`/api/scm/${id}/changes`).query({ against: 'turn:3' })).status).toBe(400)
    expect((await request(app).get(`/api/scm/${id}/diff`).query({ file: '../etc/passwd' })).status).toBe(400)
    expect((await request(app).get(`/api/scm/${id}/diff`)).status).toBe(400)
  })
})
