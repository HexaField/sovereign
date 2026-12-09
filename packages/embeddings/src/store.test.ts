import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'
import { VectorStore } from './store.js'

function tmpDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-vec-'))
  return path.join(dir, 'test.db')
}

function randomEmbedding(dims = 768): number[] {
  const vec = Array.from({ length: dims }, () => Math.random() - 0.5)
  // L2-normalize
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0))
  return vec.map((v) => v / norm)
}

describe('VectorStore', () => {
  let store: VectorStore
  let dbPath: string

  beforeEach(() => {
    dbPath = tmpDb()
    store = new VectorStore({ dbPath })
  })

  afterEach(() => {
    store.close()
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
  })

  it('inserts and retrieves a document', () => {
    const emb = randomEmbedding()
    store.insert('test', {
      id: 'doc1',
      content: 'Hello world',
      source: 'test.txt',
      embedding: emb
    })

    const doc = store.get('doc1')
    expect(doc).not.toBeNull()
    expect(doc!.content).toBe('Hello world')
    expect(doc!.source).toBe('test.txt')
  })

  it('searches by vector similarity', () => {
    const emb1 = randomEmbedding()
    const emb2 = randomEmbedding()

    store.insert('test', {
      id: 'doc1',
      content: 'Document one',
      source: 'a.txt',
      embedding: emb1
    })

    store.insert('test', {
      id: 'doc2',
      content: 'Document two',
      source: 'b.txt',
      embedding: emb2
    })

    // Search with emb1 — doc1 should rank first
    const results = store.search(emb1, { limit: 2 })
    expect(results.length).toBe(2)
    expect(results[0].id).toBe('doc1')
    expect(results[0].distance).toBeLessThan(results[1].distance)
  })

  it('filters by collection', () => {
    const emb = randomEmbedding()
    store.insert('coll-a', {
      id: 'doc1',
      content: 'In collection A',
      source: 'a.txt',
      embedding: emb
    })
    store.insert('coll-b', {
      id: 'doc2',
      content: 'In collection B',
      source: 'b.txt',
      embedding: randomEmbedding()
    })

    const results = store.search(emb, { collection: 'coll-a', limit: 10 })
    expect(results.every((r) => r.source === 'a.txt')).toBe(true)
  })

  it('finds a collection when other collections hold all the nearest vectors', () => {
    const query = randomEmbedding()
    store.insertMany(
      'coll-b',
      Array.from({ length: 20 }, (_, i) => ({ id: `b${i}`, content: `B ${i}`, source: 'b.txt', embedding: query }))
    )
    store.insert('coll-a', { id: 'a1', content: 'In collection A', source: 'a.txt', embedding: randomEmbedding() })

    const results = store.search(query, { collection: 'coll-a', limit: 1 })
    expect(results.map((r) => r.id)).toEqual(['a1'])
  })

  it('filters a store larger than the knn limit of sqlite-vec (4096)', () => {
    const query = randomEmbedding()
    store.insertMany(
      'coll-b',
      Array.from({ length: 4200 }, (_, i) => ({ id: `b${i}`, content: `B ${i}`, source: 'b.txt', embedding: query }))
    )
    store.insert('coll-a', { id: 'a1', content: 'In collection A', source: 'a.txt', embedding: randomEmbedding() })

    expect(store.search(query, { source: 'a.txt', limit: 3 }).map((r) => r.id)).toEqual(['a1'])
    expect(store.search(query, { collection: 'coll-b', limit: 2 })).toHaveLength(2)
  })

  it('batch inserts documents', () => {
    const docs = Array.from({ length: 50 }, (_, i) => ({
      id: `doc${i}`,
      content: `Document number ${i}`,
      source: 'batch.txt',
      embedding: randomEmbedding()
    }))

    store.insertMany('batch', docs)
    expect(store.count('batch')).toBe(50)
  })

  it('deletes a document', () => {
    store.insert('test', {
      id: 'doc1',
      content: 'To delete',
      source: 'x.txt',
      embedding: randomEmbedding()
    })

    expect(store.get('doc1')).not.toBeNull()
    store.delete('doc1')
    expect(store.get('doc1')).toBeNull()
  })

  it('deletes a collection', () => {
    for (let i = 0; i < 5; i++) {
      store.insert('to-delete', {
        id: `d${i}`,
        content: `Doc ${i}`,
        source: 'x.txt',
        embedding: randomEmbedding()
      })
    }

    expect(store.count('to-delete')).toBe(5)
    store.deleteCollection('to-delete')
    expect(store.count('to-delete')).toBe(0)
  })

  it('lists collections with counts', () => {
    store.insert('alpha', { id: 'a1', content: 'x', source: 's', embedding: randomEmbedding() })
    store.insert('alpha', { id: 'a2', content: 'y', source: 's', embedding: randomEmbedding() })
    store.insert('beta', { id: 'b1', content: 'z', source: 's', embedding: randomEmbedding() })

    const colls = store.listCollections()
    expect(colls).toContainEqual({ collection: 'alpha', count: 2 })
    expect(colls).toContainEqual({ collection: 'beta', count: 1 })
  })

  it('rejects embeddings with wrong dimensions', () => {
    expect(() =>
      store.insert('test', {
        id: 'bad',
        content: 'x',
        source: 's',
        embedding: [1, 2, 3] // wrong dimensions
      })
    ).toThrow(/768 dimensions/)
  })

  it('upserts on duplicate ID', () => {
    const emb = randomEmbedding()
    store.insert('test', { id: 'dup', content: 'v1', source: 's', embedding: emb })
    store.insert('test', { id: 'dup', content: 'v2', source: 's', embedding: emb })

    const doc = store.get('dup')
    expect(doc!.content).toBe('v2')
    expect(store.count('test')).toBe(1)
  })
})

describe('VectorStore score and source bookkeeping', () => {
  let store: VectorStore
  let dbPath: string
  const unit = (i: number): number[] => Array.from({ length: 768 }, (_, k) => (k === i ? 1 : 0))
  const scaled = (v: number[], f: number): number[] => v.map((x) => x * f)

  beforeEach(() => {
    dbPath = tmpDb()
    store = new VectorStore({ dbPath })
  })
  afterEach(() => {
    store.close()
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true })
  })

  it('scores cosine similarity whatever the vector length', () => {
    store.insert('c', { id: 'same', content: 'a', source: 's', embedding: scaled(unit(0), 3) })
    store.insert('c', { id: 'orth', content: 'b', source: 's', embedding: unit(1) })
    const half = unit(0).map((x, k) => x + (k === 1 ? 1 : 0))
    store.insert('c', { id: 'half', content: 'c', source: 's', embedding: half })
    const byId = Object.fromEntries(store.search(unit(0), { limit: 3 }).map((r) => [r.id, r.score]))
    expect(byId.same).toBeCloseTo(1, 4)
    expect(byId.orth).toBeCloseTo(0, 4)
    expect(byId.half).toBeCloseTo(Math.SQRT1_2, 4)
  })

  it('migrates a db created with the L2 vector table, keeping its vectors', () => {
    store.insert('c', { id: 'a', content: 'a', source: 's', embedding: unit(0) })
    store.close()
    // Recreate the pre-fix schema: L2 vec table.
    const raw = new DatabaseSync(dbPath, { allowExtension: true })
    raw.loadExtension(createRequire(import.meta.url)('sqlite-vec').getLoadablePath())
    const blob = (raw.prepare('SELECT embedding FROM vec_documents WHERE id = ?').get('a') as { embedding: Uint8Array })
      .embedding
    raw.exec('DROP TABLE vec_documents')
    raw.exec('CREATE VIRTUAL TABLE vec_documents USING vec0(id TEXT PRIMARY KEY, embedding float[768])')
    raw.prepare('INSERT INTO vec_documents (id, embedding) VALUES (?, ?)').run('a', blob)
    raw.close()
    store = new VectorStore({ dbPath })
    const [hit] = store.search(scaled(unit(0), 2))
    expect(hit.id).toBe('a')
    expect(hit.score).toBeCloseTo(1, 4)
  })

  it('deletes every chunk of a source and leaves others', () => {
    store.insert('c', { id: 'a1', content: 'a', source: '/n/a.md', embedding: unit(0) })
    store.insert('c', { id: 'a2', content: 'a', source: '/n/a.md', embedding: unit(1) })
    store.insert('c', { id: 'b1', content: 'b', source: '/n/b.md', embedding: unit(2) })
    expect(store.deleteBySource('/n/a.md')).toBe(2)
    expect(store.count()).toBe(1)
    expect(store.search(unit(0), { limit: 5 }).map((r) => r.id)).toEqual(['b1'])
  })

  it('keeps a hash per source and forgets it with the source', () => {
    store.setSourceHash('/n/a.md', 'c', 'h1')
    expect(store.getSourceHash('/n/a.md')).toBe('h1')
    store.setSourceHash('/n/a.md', 'c', 'h2')
    store.setSourceHash('/n/b.md', 'd', 'h3')
    expect(store.listHashedSources(['c'])).toEqual(['/n/a.md'])
    store.deleteBySource('/n/a.md')
    expect(store.getSourceHash('/n/a.md')).toBeNull()
  })
})
