import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { VectorStore } from './store.js'
import { search } from './indexer.js'
import { syncSources, type SyncSource } from './sync.js'

/** Stand-in for the llama.cpp embedding server: hashed bag-of-words vectors, L2-normalised. */
function fakeVector(text: string): number[] {
  const v = new Array<number>(768).fill(0)
  for (const w of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (w === 'search_document' || w === 'search_query') continue
    let h = 7
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) % 768
    v[h] += 1
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1
  return v.map((x) => x / n)
}

describe('syncSources', () => {
  let dir: string
  let store: VectorStore
  let server: http.Server
  let baseUrl: string
  let requests: string[][]
  let failing = false

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-sync-'))
    fs.mkdirSync(path.join(dir, 'memory'))
    store = new VectorStore({ dbPath: path.join(dir, 'e.db') })
    requests = []
    failing = false
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        if (failing) {
          res.statusCode = 500
          return res.end('down')
        }
        const input = JSON.parse(body).input as string[]
        requests.push(input)
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: fakeVector(t) })) }))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(async () => {
    store.close()
    await new Promise((r) => server.close(r))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const sources = (): SyncSource[] => [
    { collection: 'daily-notes', root: dir, globs: ['memory/*.md'] },
    { collection: 'memory', root: dir, globs: ['MEMORY.md'] }
  ]
  const run = () => syncSources(store, sources(), { embed: { baseUrl, retries: 0 } })
  const write = (rel: string, text: string) => fs.writeFileSync(path.join(dir, rel), text)

  it('indexes files matched by the configured globs into their collections', async () => {
    write('memory/2026-11-01.md', '# Nov 1\n- chose postgres for the ledger')
    write('MEMORY.md', '# Memory\n- Alex prefers tabs')
    write('memory/ignored.txt', 'not markdown')
    const r = await run()
    expect(r).toMatchObject({ indexed: 2, skipped: 0, removed: 0 })
    expect(store.listCollections()).toEqual([
      { collection: 'daily-notes', count: 1 },
      { collection: 'memory', count: 1 }
    ])
    expect(store.getSourceHash(path.join(dir, 'memory/2026-11-01.md'))).toMatch(/^[0-9a-f]{64}$/)
  })

  it('skips unchanged files without calling the embed server', async () => {
    write('memory/a.md', '# A\n- one note')
    await run()
    const calls = requests.length
    const r = await run()
    expect(r).toMatchObject({ indexed: 0, skipped: 1, removed: 0 })
    expect(requests.length).toBe(calls)
  })

  it('replaces the old chunks of a changed file', async () => {
    write('memory/a.md', '# A\n- uses postgres')
    await run()
    write('memory/a.md', '# A\n- moved to sqlite')
    const r = await run()
    expect(r.indexed).toBe(1)
    expect(store.count()).toBe(1)
    const hits = await search(store, 'sqlite', { embed: { baseUrl } })
    expect(hits[0].content).toContain('sqlite')
    expect(hits.some((h) => h.content.includes('postgres'))).toBe(false)
  })

  it('drops the chunks of a file that vanished or no longer matches, and only those', async () => {
    write('memory/a.md', '# A\n- first')
    write('memory/b.md', '# B\n- second')
    store.insert('manual', { id: 'm', content: 'hand indexed', source: 'manual-note', embedding: fakeVector('x') })
    await run()
    fs.rmSync(path.join(dir, 'memory/a.md'))
    const r = await run()
    expect(r.removed).toBe(1)
    expect(store.getSourceHash(path.join(dir, 'memory/a.md'))).toBeNull()
    expect(store.count('daily-notes')).toBe(1)
    expect(store.count('manual')).toBe(1)
  })

  it('splits a long daily note into chunks the embed server can take, in batches', async () => {
    const bullets = Array.from({ length: 400 }, (_, i) => `- item ${i} about the deploy pipeline`).join('\n')
    write('memory/long.md', `# Long day\n\n## Work\n${bullets}`)
    await run()
    expect(store.count('daily-notes')).toBeGreaterThan(5)
    const sent = requests.flat()
    expect(Math.max(...sent.map((t) => t.length))).toBeLessThan(1400)
    expect(requests.length).toBeLessThan(sent.length) // batched, not one call per chunk
  })

  it('fails soft: an unreachable embed server throws once, keeps the old index and retries next run', async () => {
    write('memory/a.md', '# A\n- old text')
    await run()
    write('memory/a.md', '# A\n- new text')
    write('memory/b.md', '# B\n- fresh file')
    failing = true
    await expect(run()).rejects.toThrow()
    expect(store.getSourceHash(path.join(dir, 'memory/b.md'))).toBeNull()
    failing = false
    const r = await run()
    expect(r.indexed).toBe(2)
    expect(store.count('daily-notes')).toBe(2)
  })

  it('ranks the matching note first', async () => {
    write('memory/a.md', '# Hosting\n- we decided to host the ledger on postgres in the cloud')
    write('memory/b.md', '# Garden\n- the tomato plants need watering twice a week')
    write('memory/c.md', '# Trip\n- booked the train to Lisbon for March')
    await run()
    const hits = await search(store, 'which database for the ledger postgres', { embed: { baseUrl } })
    expect(hits[0].source).toBe(path.join(dir, 'memory/a.md'))
    expect(hits[0].score).toBeGreaterThan(hits[1].score)
  })
})
