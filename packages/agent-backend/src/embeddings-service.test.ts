import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { VectorStore } from '@sovereign/embeddings'
import { createEmbeddingsService } from './embeddings-service.js'

describe('createEmbeddingsService', () => {
  let dataDir: string

  afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }))

  it('lists the collections already on disk as its first call', async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-emb-svc-'))
    const store = new VectorStore({ dbPath: path.join(dataDir, 'embeddings.db') })
    store.insert('notes', { id: 'n1', content: 'a note', source: 'a.md', embedding: new Array(768).fill(0.1) })
    store.close()

    const service = createEmbeddingsService({ dataDir })
    expect(await service.listCollections()).toEqual([{ collection: 'notes', count: 1 }])
  })
})
