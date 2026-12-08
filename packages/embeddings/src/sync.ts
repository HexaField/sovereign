/**
 * Background indexing of note files: keeps the vector store in step with the
 * files that configured sources match. A file is embedded only when its content
 * hash changed; its old chunks go once the new ones are ready, or when it vanishes.
 * `source` in the store is the absolute file path.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { EmbedOptions } from './embed.js'
import { indexText } from './indexer.js'
import type { VectorStore } from './store.js'

export interface SyncSource {
  /** Collection the matched files are indexed into. */
  collection: string
  /** Absolute directory the globs are relative to. */
  root: string
  /** Glob patterns relative to `root`. */
  globs: string[]
}

export interface SyncFailure {
  file: string
  collection: string
  error: string
}

export interface SyncResult {
  indexed: number
  skipped: number
  removed: number
  /** Files this run could not index; the next run tries them again. */
  failed: SyncFailure[]
}

/** Absolute paths of the files a source matches; a missing root matches nothing. */
export function resolveSourceFiles(source: SyncSource): string[] {
  if (!fs.existsSync(source.root)) return []
  const files = new Set<string>()
  for (const glob of source.globs) {
    for (const rel of fs.globSync(glob, { cwd: source.root })) {
      const abs = path.join(source.root, rel)
      if (fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) files.add(abs)
    }
  }
  return [...files].sort()
}

/**
 * Bring the store in step with the sources. A file that fails is reported in
 * `failed` and the run goes on; it keeps its old chunks and hash, so the next
 * run retries it.
 */
export async function syncSources(
  store: VectorStore,
  sources: SyncSource[],
  opts: { embed?: EmbedOptions } = {}
): Promise<SyncResult> {
  const result: SyncResult = { indexed: 0, skipped: 0, removed: 0, failed: [] }
  const claimed = new Set<string>()
  const wanted: Array<{ file: string; collection: string }> = []
  for (const source of sources) {
    for (const file of resolveSourceFiles(source)) {
      if (claimed.has(file)) continue // the first source to match a file owns it
      claimed.add(file)
      wanted.push({ file, collection: source.collection })
    }
  }

  for (const stale of store.listHashedSources([...new Set(sources.map((s) => s.collection))])) {
    if (claimed.has(stale)) continue
    store.deleteBySource(stale)
    result.removed++
  }

  for (const { file, collection } of wanted) {
    try {
      const text = fs.readFileSync(file, 'utf8')
      const hash = crypto.createHash('sha256').update(text).digest('hex')
      if (store.getSourceHash(file) === hash) {
        result.skipped++
        continue
      }
      await indexText(store, text, { source: file, collection, markdown: true, replace: true, embed: opts.embed })
      store.setSourceHash(file, collection, hash)
      result.indexed++
    } catch (err) {
      result.failed.push({ file, collection, error: (err as Error)?.message ?? String(err) })
    }
  }
  return result
}
