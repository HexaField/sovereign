/**
 * Indexing pipeline — takes raw text, chunks it, embeds it, and stores it
 * in the vector store.
 */

import crypto from 'node:crypto'
import { embedBatch, InputTooLargeError, type EmbedOptions } from './embed.js'
import { chunkMarkdown, chunkText, type Chunk, type ChunkOptions } from './chunker.js'
import type { VectorStore } from './store.js'

export interface IndexTextOptions {
  /** Source identifier for the text. */
  source: string
  /** Additional metadata to attach to each chunk. */
  metadata?: Record<string, unknown>
  /** Collection name. Default: 'default'. */
  collection?: string
  /** Chunk as markdown notes (heading-aware, sized for the embed server) instead of plain text. */
  markdown?: boolean
  /** Chunking options. */
  chunk?: ChunkOptions
  /** Embedding options. */
  embed?: EmbedOptions
  /** Max texts per embedding batch. Default: 32. */
  batchSize?: number
  /** Drop the source's old chunks and hash, once all of the new text is embedded. */
  replace?: boolean
}

/** Generate a deterministic document ID from source + chunk index. */
function docId(source: string, chunkIndex: number): string {
  const hash = crypto.createHash('sha256').update(`${source}:${chunkIndex}`).digest('hex')
  return hash.slice(0, 16)
}

/** Cut a chunk in two, at the whitespace nearest its middle if it has any. No text is lost. */
export function halve(chunk: Chunk): [Chunk, Chunk] {
  const { text } = chunk
  const mid = Math.floor(text.length / 2)
  let cut = 0
  for (const { index } of text.matchAll(/\s+/g)) {
    if (!cut || Math.abs(index - mid) < Math.abs(cut - mid)) cut = index
  }
  // No whitespace: cut in the middle, but not inside a surrogate pair.
  if (!cut) cut = text.codePointAt(mid - 1)! > 0xffff ? mid + 1 : mid
  return [
    { ...chunk, text: text.slice(0, cut).trimEnd(), endChar: chunk.startChar + cut },
    { ...chunk, text: text.slice(cut).trimStart(), startChar: chunk.startChar + cut }
  ]
}

/**
 * Embed chunks. The server refuses a whole request when one input is over its
 * token limit, so halve the request to find that chunk, then halve the chunk.
 */
async function embedChunks(chunks: Chunk[], opts?: EmbedOptions): Promise<Array<Chunk & { embedding: number[] }>> {
  try {
    const embeddings = await embedBatch(
      chunks.map((c) => c.text),
      'search_document',
      opts
    )
    return chunks.map((chunk, i) => ({ ...chunk, embedding: embeddings[i].embedding }))
  } catch (err) {
    if (!(err instanceof InputTooLargeError) || (chunks.length === 1 && chunks[0].text.length < 4)) throw err
    const mid = Math.ceil(chunks.length / 2)
    const [head, tail] =
      chunks.length > 1 ? [chunks.slice(0, mid), chunks.slice(mid)] : halve(chunks[0]).map((c) => [c])
    return [...(await embedChunks(head, opts)), ...(await embedChunks(tail, opts))]
  }
}

/** Index raw text (not from a file) into the vector store. Stores nothing if any chunk fails to embed. */
export async function indexText(
  store: VectorStore,
  text: string,
  opts: IndexTextOptions
): Promise<{ chunksIndexed: number }> {
  const collection = opts.collection ?? 'default'
  const batchSize = opts.batchSize ?? 32

  const chunks = opts.markdown ? chunkMarkdown(text) : chunkText(text, opts.chunk)
  const embedded: Array<Chunk & { embedding: number[] }> = []
  for (let i = 0; i < chunks.length; i += batchSize) {
    embedded.push(...(await embedChunks(chunks.slice(i, i + batchSize), opts.embed)))
  }

  // Number after embedding: a split chunk takes more than one place.
  const docs = embedded.map((chunk, index) => ({
    id: docId(opts.source, index),
    content: chunk.text,
    source: opts.source,
    metadata: {
      ...opts.metadata,
      chunkIndex: index,
      startChar: chunk.startChar,
      endChar: chunk.endChar
    },
    embedding: chunk.embedding
  }))

  if (opts.replace) store.deleteBySource(opts.source)
  store.insertMany(collection, docs)

  return { chunksIndexed: docs.length }
}

/** Search the store using a natural language query. */
export async function search(
  store: VectorStore,
  query: string,
  opts: {
    collection?: string
    source?: string
    limit?: number
    embed?: EmbedOptions
  } = {}
): Promise<import('./store.js').SearchResult[]> {
  const { embedding } = await (await import('./embed.js')).embedText(query, 'search_query', opts.embed)
  return store.search(embedding, {
    collection: opts.collection,
    source: opts.source,
    limit: opts.limit
  })
}
