// Chat Module — REST + SSE endpoints

import { Router, type RequestHandler, type Response } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import multer from 'multer'
import type { ChatModule } from './chat.js'
import { ModelLockedError, modelLockedBody, type AgentBackend, type Attachment } from '@sovereign/core'

/** A send refused by the model lock is a 409 the client can confirm; anything else is a 500. */
function sendFailed(res: Response, err: unknown): void {
  if (err instanceof ModelLockedError) res.status(409).json(modelLockedBody(err.block))
  else res.status(500).json({ error: (err as Error).message })
}

/** Simple file-backed draft store for chat input drafts (syncs across devices). */
function createChatDraftStore(dataDir: string) {
  const filePath = path.join(dataDir, 'chat-drafts.json')
  let cache: Record<string, string> = {}

  // Load from disk
  try {
    if (fs.existsSync(filePath)) {
      cache = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    }
  } catch {
    cache = {}
  }

  function save(): void {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, JSON.stringify(cache), 'utf-8')
    } catch {
      /* ignore */
    }
  }

  return {
    get(threadId: string): string {
      return cache[threadId] ?? ''
    },
    set(threadId: string, text: string): void {
      if (text) {
        cache[threadId] = text
      } else {
        delete cache[threadId]
      }
      save()
    }
  }
}

export interface ChatRoutesOptions {
  /** Base URL of the llama-server (e.g. http://127.0.0.1:9090).
   *  When provided, GET /api/llm/slots is exposed as a thin proxy so the
   *  client can poll prefill progress without knowing the internal URL. */
  llamaBaseUrl?: string
  /** Largest file POST /api/uploads takes, in MiB, read on each request (config `uploads.maxFileMb`).
   *  Absent: the config default, 2048. */
  maxUploadMb?: () => number
}

/** The config default of `uploads.maxFileMb`, for callers that pass no setting (tests). */
const DEFAULT_MAX_UPLOAD_MB = 2048

/** A size limit in MiB as people read it: `2 GB` from 1024 up, `50 MB` below. */
export function formatUploadLimit(mb: number): string {
  return mb >= 1024 ? `${Number((mb / 1024).toFixed(1))} GB` : `${mb} MB`
}

/** MIME types that require inline binary encoding (images for vision,
 *  PDFs for document blocks). Everything else gets a disk-path reference
 *  so the LLM reads the file with its Read tool. */
const INLINE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'])

/** Infer MIME type from file extension. */
const MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.ts': 'text/plain',
  '.js': 'text/plain',
  '.py': 'text/plain',
  '.rs': 'text/plain',
  '.go': 'text/plain',
  '.html': 'text/html',
  '.css': 'text/css',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/plain',
  '.sh': 'text/plain',
  '.sql': 'text/plain',
  '.log': 'text/plain'
}

/** Read an uploaded file from disk and return an Attachment.
 *  Validates the resolved path stays within allowedDir to prevent path traversal.
 *
 *  Binary types (images, PDFs) load file data into a Buffer for inline
 *  encoding. Text-based files only carry a disk path — the agent backend
 *  emits a path reference so the LLM reads the file via its Read tool
 *  instead of receiving the full content in the prompt. */
export function readUploadedFile(filePath: string, allowedDir: string): Attachment | null {
  try {
    const resolved = path.resolve(filePath)
    const resolvedDir = path.resolve(allowedDir)
    if (!resolved.startsWith(resolvedDir + path.sep) && resolved !== resolvedDir) {
      return null // path traversal attempt
    }
    const name = path.basename(resolved)
    // Strip the UUID prefix added during upload (e.g. "a1b2c3d4-original.txt" → "original.txt")
    const dashIdx = name.indexOf('-')
    const originalName = dashIdx > 0 ? name.slice(dashIdx + 1) : name
    // Infer media type from extension
    const ext = path.extname(originalName).toLowerCase()
    const mediaType = MIME_MAP[ext] || 'application/octet-stream'

    if (INLINE_MIME.has(mediaType)) {
      // Binary type — load data for inline base64 encoding
      const data = fs.readFileSync(resolved)
      return { name: originalName, mediaType, data, path: resolved }
    }
    // Text-based file — path reference only, no data loaded
    return { name: originalName, mediaType, path: resolved }
  } catch {
    return null
  }
}

/** A thread open slower than this goes to the server log. */
const SLOW_THREAD_OPEN_MS = 2000

const TIMING_FIELDS = [
  'totalMs',
  'historyMs',
  'historyChars',
  'parseMs',
  'renderMs',
  'turns',
  'replayMs',
  'replayItems',
  'failures'
] as const

/** The log line for one client report, or undefined when the open was fast and clean.
 *  Only numbers and the two known reasons reach the log: a body cannot forge lines. */
export function threadOpenLine(threadId: string, body: Record<string, unknown>): string | undefined {
  const num = (key: string) => (typeof body[key] === 'number' ? Math.round(body[key] as number) : undefined)
  if (!((num('totalMs') ?? 0) >= SLOW_THREAD_OPEN_MS) && !num('failures')) return undefined
  const fields = TIMING_FIELDS.flatMap((key) => (num(key) === undefined ? [] : [`${key}=${num(key)}`]))
  const reason = body.reason === 'reconnect' ? 'reconnect' : 'open'
  const hidden = body.hidden === true ? ' hidden' : ''
  return `[thread-open] thread=${encodeURIComponent(threadId)} reason=${reason}${hidden} ${fields.join(' ')}`
}

export function createChatRoutes(
  chatModule: ChatModule,
  backend: AgentBackend,
  dataDir: string,
  opts?: ChatRoutesOptions
): Router {
  const router = Router()
  const draftStore = createChatDraftStore(dataDir)

  // ── File upload endpoint ────────────────────────────────────────────
  const uploadsDir = path.join(dataDir, 'uploads')
  fs.mkdirSync(uploadsDir, { recursive: true })

  // Multer streams each file to disk, so the size limit costs no memory. One
  // multer per request: the limit is read from config each time, and the name
  // of the file being written is what a refusal names (files arrive in order).
  const receiveUploads: RequestHandler = (req, res, next) => {
    const maxMb = opts?.maxUploadMb?.() ?? DEFAULT_MAX_UPLOAD_MB
    let current = ''
    const upload = multer({
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, uploadsDir),
        filename: (_req, file, cb) => {
          current = file.originalname
          const id = crypto.randomUUID().split('-')[0]
          cb(null, `${id}-${file.originalname}`)
        }
      }),
      limits: { fileSize: maxMb * 1024 * 1024 }
    })
    upload.array('files', 20)(req, res, (err?: unknown) => {
      if (!err) return next()
      if (err instanceof multer.MulterError) {
        const error =
          err.code === 'LIMIT_FILE_SIZE'
            ? `${current || 'A file'} is larger than ${formatUploadLimit(maxMb)}`
            : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
              ? 'At most 20 files per upload'
              : err.message
        res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error })
        return
      }
      res.status(500).json({ error: `Upload failed: ${(err as Error)?.message ?? String(err)}` })
    })
  }

  router.post('/api/uploads', receiveUploads, (req, res) => {
    const files = req.files as Express.Multer.File[] | undefined
    if (!files?.length) {
      res.status(400).json({ error: 'no files provided' })
      return
    }
    const results = files.map((f) => ({
      name: f.originalname,
      path: f.path,
      size: f.size,
      mediaType: f.mimetype || 'application/octet-stream'
    }))
    res.json({ files: results })
  })

  router.get('/api/chat/status', (_req, res) => {
    res.json({ status: backend.status() })
  })

  // ── LLM slot status — proxied from llama-server for prefill progress ──
  // Returns raw /slots response from llama-server so the client can compute
  // prefill % without needing to know the internal llama-server URL.
  // Returns 503 when llamaBaseUrl is not configured or the server is down.
  router.get('/api/llm/slots', async (_req, res) => {
    const base = opts?.llamaBaseUrl
    if (!base) {
      res.status(503).json({ error: 'llm endpoint not configured' })
      return
    }
    try {
      const r = await fetch(`${base}/slots`)
      if (!r.ok) {
        res.status(r.status).json({ error: 'upstream error' })
        return
      }
      const data = await r.json()
      res.json(data)
    } catch {
      res.status(503).json({ error: 'llm unreachable' })
    }
  })

  // Context budget for a thread — resolves threadId → sessionKey, then
  // delegates to backend.getContextBudget(). Used by the UI context bar.
  router.get('/api/chat/context-budget', async (req, res) => {
    const threadId = (req.query.threadId as string) ?? ''
    if (!threadId) return res.status(400).json({ error: 'threadId query param required' })
    const sessionKey = chatModule.getSessionKeyForThread(threadId) ?? threadId
    try {
      const budget = await backend.getContextBudget(sessionKey)
      res.json(budget ?? { tokens: 0 })
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? 'context budget unavailable' })
    }
  })

  // ── Chat draft sync endpoints ──────────────────────────────────────
  router.get('/api/chat/draft', (req, res) => {
    const thread = req.query.thread as string
    if (!thread) return res.status(400).json({ error: 'thread query param required' })
    res.json({ text: draftStore.get(thread) })
  })

  router.put('/api/chat/draft', (req, res) => {
    const { threadId, text } = req.body ?? {}
    if (!threadId) return res.status(400).json({ error: 'threadId required' })
    draftStore.set(threadId, text ?? '')
    res.json({ ok: true })
  })

  // ── File upload endpoint ──
  router.post('/api/chat/upload', async (req, res) => {
    try {
      // Accept multipart form data with files
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      await new Promise<void>((resolve) => req.on('end', resolve))
      const body = Buffer.concat(chunks)

      // Parse multipart boundary
      const contentType = req.headers['content-type'] || ''
      const boundaryMatch = contentType.match(/boundary=(.+)/)
      if (!boundaryMatch) {
        // Fallback: treat entire body as single file upload with base64 encoding
        const { name, data } = JSON.parse(body.toString('utf-8'))
        return res.json({ files: [{ name, data }] })
      }

      // For now, accept JSON with base64-encoded files
      return res.status(400).json({ error: 'Use JSON upload with base64 data' })
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  router.post('/api/chat/send', async (req, res) => {
    try {
      const { threadId, message, attachments, origin, immediate, contextOnly, takeOver } = req.body ?? {}
      if (!threadId || (!message && !attachments?.length)) {
        return res.status(400).json({ error: 'threadId and message are required' })
      }
      // Convert path-based attachment payloads to Attachment objects.
      // Each entry must have { path } pointing to a file in data/uploads/.
      const parsed: Attachment[] | undefined = attachments
        ?.map((a: { path?: string }) => {
          if (!a.path) return null
          return readUploadedFile(a.path, uploadsDir)
        })
        .filter((a: Attachment | null): a is Attachment => a !== null)
      const opts: Record<string, unknown> = {}
      if (origin) opts.origin = origin
      if (immediate) opts.immediate = true
      if (typeof takeOver === 'boolean') opts.takeOver = takeOver
      if (contextOnly === true) {
        if (!message || attachments?.length) {
          return res.status(400).json({ error: 'contextOnly takes a message and no attachments' })
        }
        opts.contextOnly = true
      }
      await chatModule.handleSend(threadId, message || '', parsed, Object.keys(opts).length > 0 ? opts : undefined)
      // Return current queue snapshot so HTTP-only clients have a fresh view
      // without waiting for the SSE round-trip.
      res.json({ success: true, queue: chatModule.getQueueSnapshot(threadId) })
    } catch (err) {
      sendFailed(res, err)
    }
  })

  // ── Outbound queue endpoints ─────────────────────────────────────
  router.get('/api/threads/:threadId/queue', (req, res) => {
    res.json({ items: chatModule.getQueueSnapshot(req.params.threadId) })
  })

  router.delete('/api/chat/queue/:id', (req, res) => {
    const ok = chatModule.cancelQueued(req.params.id)
    if (!ok) return res.status(404).json({ error: 'not cancellable (missing or in-flight)' })
    res.json({ ok: true })
  })

  router.post('/api/chat/queue/:id/retry', (req, res) => {
    const ok = chatModule.retryQueued(req.params.id)
    if (!ok) return res.status(404).json({ error: 'not retriable' })
    res.json({ ok: true })
  })

  router.post('/api/chat/queue/:id/force-send', async (req, res) => {
    try {
      const ok = await chatModule.forceSend(req.params.id)
      if (!ok) return res.status(404).json({ error: 'not force-sendable (missing or already sending)' })
      res.json({ ok: true })
    } catch (err) {
      sendFailed(res, err)
    }
  })

  router.post('/api/chat/sessions', async (_req, res) => {
    try {
      const label = _req.body?.label as string | undefined
      const result = await chatModule.handleSessionCreate(label)
      res.json(result)
    } catch (err) {
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ── HTTP endpoint for thread history (fast, independent of SSE) ──
  // Cache for history responses (short TTL to avoid re-parsing 3MB JSONL on every request)
  const historyResponseCache = new Map<string, { data: any; timestamp: number }>()
  const HISTORY_CACHE_TTL = 5000 // 5s — fresh enough for human perception, avoids constant re-parse
  // A new turn or an accepted send changes a thread's history. Drop the entry
  // here, for every reader — not only while an SSE stream for that thread is
  // open (WS clients, SubagentCard, and API callers have none).
  for (const event of ['chat.turn', 'chat.message.sent']) {
    chatModule.chatEvents.on(event, (data: Record<string, unknown>) => {
      if (typeof data.threadId === 'string') historyResponseCache.delete(data.threadId)
    })
  }

  // Periodic cleanup of stale cache entries (prevent unbounded growth)
  setInterval(() => {
    const now = Date.now()
    for (const [key, entry] of historyResponseCache) {
      if (now - entry.timestamp > HISTORY_CACHE_TTL * 6) {
        // 30s expiry
        historyResponseCache.delete(key)
      }
    }
  }, 30_000)

  router.get('/api/threads/:threadId/history', async (req, res) => {
    const threadId = req.params.threadId
    const sessionKey = chatModule.resolveSessionKey(threadId)
    const before = req.query.before ? Number(req.query.before) : undefined
    const limit = req.query.limit ? Number(req.query.limit) : undefined
    const paginationOpts = before || limit ? { before, limit } : undefined

    // Only use cache for initial loads (no cursor) — paginated requests bypass
    if (!paginationOpts) {
      const cached = historyResponseCache.get(threadId)
      if (cached && Date.now() - cached.timestamp < HISTORY_CACHE_TTL) {
        const json = JSON.stringify(cached.data)
        const etag = `"${crypto.createHash('md5').update(json).digest('hex')}"`
        if (req.headers['if-none-match'] === etag) {
          return res.status(304).end()
        }
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('ETag', etag)
        return res.send(json)
      }
    }

    try {
      const result = await backend.getHistory(sessionKey, paginationOpts)
      const data = { turns: result.turns, hasMore: result.hasMore, oldestTimestamp: result.oldestTimestamp }

      // Cache only non-paginated initial loads
      if (!paginationOpts) {
        historyResponseCache.set(threadId, { data, timestamp: Date.now() })
      }
      const json = JSON.stringify(data)
      const etag = `"${crypto.createHash('md5').update(json).digest('hex')}"`
      if (req.headers['if-none-match'] === etag) {
        return res.status(304).end()
      }
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('ETag', etag)
      res.send(json)
    } catch (err) {
      // Not an empty history: the client says it could not load, and offers a retry.
      console.error(`[chat] history read failed for ${threadId}:`, (err as Error).message)
      res.status(500).json({ error: (err as Error).message })
    }
  })

  // ── Archived (pre-compaction) history ─────────────────────────────────
  router.get('/api/threads/:threadId/history/archived', async (req, res) => {
    const threadId = req.params.threadId
    const sessionKey = chatModule.resolveSessionKey(threadId)
    const before = req.query.before ? Number(req.query.before) : undefined
    const limit = req.query.limit ? Number(req.query.limit) : undefined
    const paginationOpts = before || limit ? { before, limit } : undefined
    try {
      if (typeof backend.getArchivedHistory !== 'function') {
        return res.json({ turns: [], hasMore: false, archiveCount: 0 })
      }
      const result = await backend.getArchivedHistory(sessionKey, paginationOpts)
      res.json(result)
    } catch {
      res.json({ turns: [], hasMore: false, archiveCount: 0 })
    }
  })

  // The client's own timing of each thread open; the slow and failed ones go to the log.
  router.post('/api/threads/:threadId/load-timing', (req, res) => {
    const line = threadOpenLine(req.params.threadId, req.body ?? {})
    if (line) console.warn(line)
    res.status(204).end()
  })

  // ── SSE endpoint for per-thread live event streaming ──────────────────
  router.get('/api/threads/:threadId/events', async (req, res) => {
    const threadId = req.params.threadId
    const emitter = chatModule.chatEvents

    // SSE headers
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    })

    const connectedAt = performance.now()
    // SSE sequence counter for this connection
    let seq = 0
    let sentBytes = 0

    // Helper to write SSE event with sequence ID
    function send(event: string, data: unknown): void {
      try {
        seq++
        const frame = `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`
        sentBytes += Buffer.byteLength(frame)
        res.write(frame)
      } catch {
        // Connection may be closed
      }
    }

    // Track this SSE client
    chatModule.trackSSEClient(threadId)

    // Send lightweight initial state immediately (no blocking I/O)
    send('backend-status', { status: backend.status() })

    // Always send the current queue snapshot on connect so the client can
    // render queued/sending/failed items without a separate REST round-trip.
    send('queue', { threadId, items: chatModule.getQueueSnapshot(threadId) })

    // Replay cached live state for in-progress work
    const live = chatModule.getLiveState(threadId)
    const activeStatus = live.status
    let replayedItems = 0
    if (activeStatus && activeStatus !== 'idle') {
      send('status', { status: activeStatus, threadId })
      if (live.work?.length) {
        // Only replay the latest thinking item (not all accumulated ones)
        let lastThinkingIdx = -1
        for (let i = live.work.length - 1; i >= 0; i--) {
          if (live.work[i].type === 'thinking') {
            if (lastThinkingIdx === -1) lastThinkingIdx = i
          }
        }
        for (let i = 0; i < live.work.length; i++) {
          const item = live.work[i]
          // Skip all thinking items except the latest
          if (item.type === 'thinking' && i !== lastThinkingIdx) continue
          send('work', { work: item, threadId })
          replayedItems++
        }
      }
      if (live.streamText) {
        send('stream', { text: live.streamText, threadId, replay: true })
      }
      // Ensure the JSONL poll is running for this thread
      chatModule.ensurePolling(threadId, activeStatus)
    }
    // Replay the last error even when status is idle — the error persists until
    // the agent successfully completes a new turn, so a page reload must still
    // show it even if the thread has returned to idle after the failure.
    if (live.lastError) {
      send('error', { error: live.lastError, threadId, replay: true })
    }

    // The client times a thread open up to this marker.
    send('replay-end', { threadId, items: replayedItems })
    console.log(
      `[sse] connect thread=${threadId} status=${activeStatus ?? 'idle'} items=${replayedItems} bytes=${sentBytes} ms=${(performance.now() - connectedAt).toFixed(0)}`
    )

    // Subscribe to chat-level events (includes backend events + JSONL-polled work)
    const handlers: Array<{ event: string; handler: (...args: any[]) => void }> = []

    function addHandler(event: string, fn: (data: Record<string, unknown>) => void): void {
      emitter.on(event, fn)
      handlers.push({ event, handler: fn })
    }

    function forThread(data: Record<string, unknown>): boolean {
      return data.threadId === threadId
    }

    addHandler('chat.status', (data) => {
      if (forThread(data)) send('status', data)
    })
    addHandler('chat.stream', (data) => {
      if (forThread(data)) send('stream', data)
    })
    addHandler('chat.work', (data) => {
      if (forThread(data)) send('work', data)
    })
    addHandler('chat.turn', (data) => {
      if (forThread(data)) send('turn', data)
    })
    addHandler('chat.compacting', (data) => {
      if (forThread(data)) send('compacting', data)
    })
    addHandler('chat.error', (data) => {
      if (forThread(data)) send('error', data)
    })
    addHandler('chat.queue', (data) => {
      if (forThread(data)) send('queue', data)
    })
    // chat.user-message handler removed — user turns come from history (single source of truth)
    addHandler('backend.status', (data) => {
      send('backend-status', data)
    })

    // Keep-alive ping every 30s
    const pingTimer = setInterval(() => {
      try {
        res.write(': keepalive\n\n')
      } catch {
        // Connection closed
      }
    }, 30000)

    // Cleanup on disconnect
    req.on('close', () => {
      clearInterval(pingTimer)
      chatModule.untrackSSEClient(threadId)
      for (const { event, handler } of handlers) {
        emitter.off(event, handler)
      }
    })
  })

  return router
}
