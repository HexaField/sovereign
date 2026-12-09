/**
 * Vector store backed by node:sqlite + sqlite-vec.
 * Each collection holds documents with metadata and their embedding vectors.
 * All data stays on disk at the configured path — nothing leaves the machine.
 *
 * Uses Node's built-in SQLite (node:sqlite, available since Node 22.5)
 * to avoid native binding compilation issues.
 */

import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'

// sqlite-vec uses optional platform-specific native deps. Under pnpm's strict
// hoisting, the ESM import resolves from the repo root (where vitest runs) but
// the native bindings only appear inside the package's own node_modules.
// createRequire anchored to this file resolves through the local tree reliably.
const require = createRequire(import.meta.url)
const sqliteVec = require('sqlite-vec') as { getLoadablePath: () => string; load: (db: unknown) => void }

export interface Document {
  /** Unique document ID (caller-assigned or auto-generated). */
  id: string
  /** The raw text content. */
  content: string
  /** Source identifier (file path, URL, entity type, etc.). */
  source: string
  /** Arbitrary JSON metadata. */
  metadata?: Record<string, unknown>
  /** Pre-computed embedding vector. If omitted, caller must embed before insert. */
  embedding?: number[]
}

export interface SearchResult {
  id: string
  content: string
  source: string
  metadata: Record<string, unknown>
  distance: number
  score: number
}

export interface StoreOptions {
  /** Path to the SQLite database file. */
  dbPath: string
  /** Embedding dimensions. Default: 768 (nomic-embed-text-v1.5). */
  dimensions?: number
}

export class VectorStore {
  private db: DatabaseSync
  private dimensions: number

  constructor(opts: StoreOptions) {
    this.dimensions = opts.dimensions ?? 768
    this.db = new DatabaseSync(opts.dbPath, { allowExtension: true })

    // Load sqlite-vec extension
    this.db.loadExtension(sqliteVec.getLoadablePath())

    // Enable WAL for concurrent reads during writes
    this.db.exec('PRAGMA journal_mode = WAL')
    // The server's background indexer and the agent tools open the same file.
    this.db.exec('PRAGMA busy_timeout = 5000')

    this.initSchema()
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        collection TEXT NOT NULL,
        content TEXT NOT NULL,
        source TEXT NOT NULL,
        metadata TEXT DEFAULT '{}',
        chunk_index INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_documents_collection
        ON documents(collection);

      CREATE INDEX IF NOT EXISTS idx_documents_source
        ON documents(source);

      -- Content hash of each file the background indexer has indexed.
      CREATE TABLE IF NOT EXISTS source_hashes (
        source TEXT PRIMARY KEY,
        collection TEXT NOT NULL,
        hash TEXT NOT NULL
      );
    `)

    // vec0 virtual tables can't use IF NOT EXISTS. The metric must be cosine:
    // vec0 defaults to L2, and `score = 1 - distance` is only a similarity for cosine.
    const existing = this.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'vec_documents'").get() as
      | { sql: string }
      | undefined
    if (!existing) {
      this.createVecTable()
    } else if (!/distance_metric\s*=\s*cosine/i.test(existing.sql)) {
      // Older db: rebuild the table as cosine, keeping every stored vector.
      const rows = this.db.prepare('SELECT id, embedding FROM vec_documents').all() as Array<{
        id: string
        embedding: Uint8Array
      }>
      this.db.exec('BEGIN')
      try {
        this.db.exec('DROP TABLE vec_documents')
        this.createVecTable()
        const ins = this.db.prepare('INSERT INTO vec_documents (id, embedding) VALUES (?, ?)')
        for (const r of rows) ins.run(r.id, r.embedding)
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }
    }
  }

  private createVecTable(): void {
    this.db.exec(
      `CREATE VIRTUAL TABLE vec_documents USING vec0(
        id TEXT PRIMARY KEY,
        embedding float[${this.dimensions}] distance_metric=cosine
      )`
    )
  }

  /** Insert a document with its embedding into a collection. */
  insert(collection: string, doc: Document): void {
    if (!doc.embedding || doc.embedding.length !== this.dimensions) {
      throw new Error(`Embedding required with ${this.dimensions} dimensions, got ${doc.embedding?.length ?? 0}`)
    }

    const insertDoc = this.db.prepare(`
      INSERT OR REPLACE INTO documents (id, collection, content, source, metadata, chunk_index, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `)

    const deleteVec = this.db.prepare('DELETE FROM vec_documents WHERE id = ?')
    const insertVec = this.db.prepare(`
      INSERT INTO vec_documents (id, embedding)
      VALUES (?, ?)
    `)

    // node:sqlite doesn't have a transaction() helper — use exec
    this.db.exec('BEGIN')
    try {
      insertDoc.run(
        doc.id,
        collection,
        doc.content,
        doc.source,
        JSON.stringify(doc.metadata ?? {}),
        (doc.metadata?.chunkIndex as number) ?? 0
      )
      // vec0 virtual tables don't support INSERT OR REPLACE — delete first
      deleteVec.run(doc.id)
      insertVec.run(doc.id, new Uint8Array(new Float32Array(doc.embedding).buffer))
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /** Batch insert documents. Runs in a single transaction for speed. */
  insertMany(collection: string, docs: Document[]): void {
    const insertDoc = this.db.prepare(`
      INSERT OR REPLACE INTO documents (id, collection, content, source, metadata, chunk_index, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    `)

    const deleteVec = this.db.prepare('DELETE FROM vec_documents WHERE id = ?')
    const insertVec = this.db.prepare(`
      INSERT INTO vec_documents (id, embedding)
      VALUES (?, ?)
    `)

    this.db.exec('BEGIN')
    try {
      for (const doc of docs) {
        if (!doc.embedding || doc.embedding.length !== this.dimensions) {
          throw new Error(`Document ${doc.id}: embedding required with ${this.dimensions} dimensions`)
        }
        insertDoc.run(
          doc.id,
          collection,
          doc.content,
          doc.source,
          JSON.stringify(doc.metadata ?? {}),
          (doc.metadata?.chunkIndex as number) ?? 0
        )
        deleteVec.run(doc.id)
        insertVec.run(doc.id, new Uint8Array(new Float32Array(doc.embedding).buffer))
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /**
   * Search for similar documents by embedding vector.
   * Returns results ordered by distance (ascending — closest first).
   */
  search(
    queryEmbedding: number[],
    opts: {
      collection?: string
      source?: string
      limit?: number
    } = {}
  ): SearchResult[] {
    const limit = opts.limit ?? 10
    const query = new Uint8Array(new Float32Array(queryEmbedding).buffer)

    const where: string[] = []
    const filters: string[] = []
    if (opts.collection) {
      where.push('d.collection = ?')
      filters.push(opts.collection)
    }
    if (opts.source) {
      where.push('d.source = ?')
      filters.push(opts.source)
    }

    // The vec0 knn knows no filter and takes at most k = 4096, so a filtered
    // search computes the distance of each matching row itself: exact, and
    // independent of how many vectors other collections hold.
    const sql = where.length
      ? `SELECT d.id, d.content, d.source, d.metadata, vec_distance_cosine(v.embedding, ?) AS distance
         FROM documents d JOIN vec_documents v ON v.id = d.id
         WHERE ${where.join(' AND ')}
         ORDER BY distance
         LIMIT ?`
      : `SELECT d.id, d.content, d.source, d.metadata, knn.distance
         FROM (SELECT id, distance FROM vec_documents WHERE embedding MATCH ? AND k = ?) knn
         JOIN documents d ON d.id = knn.id
         ORDER BY knn.distance`
    const params = where.length ? [query, ...filters, limit] : [query, limit]

    const rows = this.db.prepare(sql).all(...params) as Array<{
      id: string
      content: string
      source: string
      metadata: string
      distance: number
    }>

    return rows.map((r) => ({
      id: r.id,
      content: r.content,
      source: r.source,
      metadata: JSON.parse(r.metadata),
      distance: r.distance,
      // The vec table uses cosine distance, so similarity = 1 - distance.
      score: 1 - r.distance
    }))
  }

  /** Delete a document by ID. */
  delete(id: string): void {
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM documents WHERE id = ?').run(id)
      this.db.prepare('DELETE FROM vec_documents WHERE id = ?').run(id)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /** Delete every chunk of a source and its stored hash. Returns the number of chunks removed. */
  deleteBySource(source: string): number {
    const ids = this.db.prepare('SELECT id FROM documents WHERE source = ?').all(source) as Array<{ id: string }>
    this.db.exec('BEGIN')
    try {
      const delVec = this.db.prepare('DELETE FROM vec_documents WHERE id = ?')
      for (const { id } of ids) delVec.run(id)
      this.db.prepare('DELETE FROM documents WHERE source = ?').run(source)
      this.db.prepare('DELETE FROM source_hashes WHERE source = ?').run(source)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return ids.length
  }

  /** The content hash recorded for a source by the background indexer, or null. */
  getSourceHash(source: string): string | null {
    const row = this.db.prepare('SELECT hash FROM source_hashes WHERE source = ?').get(source) as
      | { hash: string }
      | undefined
    return row?.hash ?? null
  }

  setSourceHash(source: string, collection: string, hash: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO source_hashes (source, collection, hash) VALUES (?, ?, ?)')
      .run(source, collection, hash)
  }

  /** Sources the background indexer has hashed, in the given collections. */
  listHashedSources(collections: string[]): string[] {
    if (collections.length === 0) return []
    const rows = this.db
      .prepare(`SELECT source FROM source_hashes WHERE collection IN (${collections.map(() => '?').join(',')})`)
      .all(...collections) as Array<{ source: string }>
    return rows.map((r) => r.source)
  }

  /** Delete all documents in a collection. */
  deleteCollection(collection: string): void {
    const ids = this.db.prepare('SELECT id FROM documents WHERE collection = ?').all(collection) as Array<{
      id: string
    }>

    if (ids.length === 0) return

    this.db.exec('BEGIN')
    try {
      for (const { id } of ids) {
        this.db.prepare('DELETE FROM vec_documents WHERE id = ?').run(id)
      }
      this.db.prepare('DELETE FROM documents WHERE collection = ?').run(collection)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  /** List all collections with document counts. */
  listCollections(): Array<{ collection: string; count: number }> {
    return this.db
      .prepare('SELECT collection, COUNT(*) as count FROM documents GROUP BY collection ORDER BY collection')
      .all() as Array<{ collection: string; count: number }>
  }

  /** Count documents in a collection (or all if omitted). */
  count(collection?: string): number {
    if (collection) {
      const row = this.db.prepare('SELECT COUNT(*) as n FROM documents WHERE collection = ?').get(collection) as {
        n: number
      }
      return row.n
    }
    const row = this.db.prepare('SELECT COUNT(*) as n FROM documents').get() as { n: number }
    return row.n
  }

  /** Get a document by ID. */
  get(id: string): Omit<Document, 'embedding'> | null {
    const row = this.db.prepare('SELECT id, content, source, metadata FROM documents WHERE id = ?').get(id) as
      | { id: string; content: string; source: string; metadata: string }
      | undefined
    if (!row) return null
    return {
      id: row.id,
      content: row.content,
      source: row.source,
      metadata: JSON.parse(row.metadata)
    }
  }

  /** Close the database connection. */
  close(): void {
    this.db.close()
  }
}
