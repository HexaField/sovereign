import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { embedHealthCheck } from './embed.js'
import { search } from './indexer.js'
import { VectorStore } from './store.js'
import { syncSources } from './sync.js'

// Real llama.cpp embedding server on :9092; skipped when it is not up.
const baseUrl = 'http://127.0.0.1:9092'
const up = await embedHealthCheck(baseUrl)

describe('syncSources against the real embedding server', () => {
  it.skipIf(!up)('indexes real-looking notes and ranks the matching note first', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sovereign-sync-real-'))
    try {
      fs.mkdirSync(path.join(dir, 'memory'))
      const notes: Record<string, string> = {
        '2026-11-03.md':
          '# 2026-11-03\n\n## Storage\n- Decided to keep the vector index in SQLite with sqlite-vec instead of running a separate Qdrant server.\n- Reason: one file, no daemon, easy backup.\n\n## Misc\n- Called the plumber about the kitchen tap.',
        '2026-11-10.md':
          '# 2026-11-10\n\n## Garden\n- Tomatoes need staking before the weekend.\n- Ordered two bags of compost.\n\n## Travel\n- Booked the train to Lisbon for the March trip.',
        '2026-11-17.md':
          '# 2026-11-17\n\n## Voice\n- Switched dictation to the local whisper model; latency is fine on the GPU.\n- Text to speech stays on the Kokoro service.'
      }
      for (const [f, t] of Object.entries(notes)) fs.writeFileSync(path.join(dir, 'memory', f), t)
      const store = new VectorStore({ dbPath: path.join(dir, 'e.db') })
      const r = await syncSources(store, [{ collection: 'daily-notes', root: dir, globs: ['memory/*.md'] }], {
        embed: { baseUrl }
      })
      expect(r.indexed).toBe(3)
      const hits = await search(store, 'what did we decide about the vector database', { embed: { baseUrl } })
      console.log('scores', hits.map((h) => `${path.basename(h.source)}:${h.score.toFixed(3)}`).join(' '))
      expect(path.basename(hits[0].source)).toBe('2026-11-03.md')
      expect(hits[0].score).toBeGreaterThan(hits[1].score)
      store.close()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
