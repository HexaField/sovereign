import * as fs from 'node:fs/promises'
import * as nodePath from 'node:path'
import * as os from 'node:os'
import { Router, type RequestHandler } from 'express'
import type { FileService } from './files.js'
import { PathTraversalError, isWithin, realpathNearest, resolveInside } from './files.js'
import { randomUUID } from 'node:crypto'
import multer from 'multer'
import { UPLOAD_TEMP_PREFIX, buildTree } from './tree.js'
import { createFileListCache, searchFiles, type FileList } from './file-search.js'

type ProjectResolver = (project: string) => string

/** Extensions of files that are never read as text. */
const BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.woff',
  '.woff2',
  '.ttf',
  '.pdf',
  '.zip',
  '.gz',
  '.mp3',
  '.mp4',
  '.m4v',
  '.m4a',
  '.mov',
  '.webm',
  '.ogg',
  '.ogv',
  '.wav',
  '.flac',
  '.wasm'
])

/**
 * The one byte range of a `Range: bytes=a-b` header, clamped to the file; `null` when there is
 * no usable single range (the whole file is sent), `'unsatisfiable'` when it starts past the end.
 */
export function parseByteRange(
  header: string | undefined,
  size: number
): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '')
  if (!m || (m[1] === '' && m[2] === '')) return null
  let start: number
  let end: number
  if (m[1] === '') {
    // Suffix range: the last n bytes.
    start = Math.max(0, size - Number(m[2]))
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start >= size || start > end) return 'unsatisfiable'
  return { start, end }
}

export interface FileRoot {
  id: string
  name: string
  path: string
}

export type RootsProvider = () => FileRoot[]

export interface FileRouterOptions {
  /** Default cwd used to enumerate workspace files for the `/workspace` endpoints. */
  workspaceRoot?: string
  /** Directories under `workspaceRoot` the `/workspace` listing leaves out (Sovereign's runtime data dir). */
  workspaceExclude?: string[]
  /**
   * Returns all browsable roots (org paths). Used by GET /roots and GET /search,
   * and as the only places (with `workspaceRoot`) a `project` may be. Without
   * roots every project-relative route refuses.
   */
  getRoots?: RootsProvider
  /**
   * Sovereign's uploads dir (`<data dir>/uploads`). Absolute-path reads may reach it wherever it is, also inside the
   * data dir that is otherwise closed: a user message's file chips open the files the user uploaded.
   */
  uploadsDir?: string
  /** The largest file `POST /upload` takes; `DEFAULT_MAX_UPLOAD_BYTES` (2 GiB) when unset. */
  maxUploadBytes?: number
  /** Lists the files under a root for GET /search; defaults to ripgrep with a walk fallback. */
  listFiles?: (root: string) => Promise<FileList>
}

export function createFileRouter(
  fileService: FileService,
  authMiddleware?: RequestHandler,
  resolveProject?: ProjectResolver,
  options: FileRouterOptions = {}
): Router {
  const router = Router()

  if (authMiddleware) {
    router.use(authMiddleware)
  }

  // ── Confinement ──────────────────────────────────────────────────────
  // Sovereign has no login, so these routes are what a request can reach on
  // disk. A `project` must be an org root, the workspace root or a folder below
  // one; absolute-path reads may also reach the home dir. Symlinks are
  // resolved before the check, so a link cannot lead out.
  const projectRoots = async (): Promise<string[]> => {
    const paths = [...(options.getRoots ? options.getRoots() : []).map((r) => r.path), options.workspaceRoot ?? '']
      .map((p) => p.trim())
      .filter((p) => nodePath.isAbsolute(p))
    return Promise.all(paths.map((p) => realpathNearest(p)))
  }
  const readRoots = async (): Promise<string[]> => [await realpathNearest(os.homedir()), ...(await projectRoots())]
  /** Credentials under home: no file route reads them, whatever the root. */
  const SECRET_PATHS = ['.ssh', '.gnupg', '.aws', '.netrc', '.git-credentials', '.config/gh', '.sovereign/data']
  const secretRoots = async (): Promise<string[]> => {
    const home = await realpathNearest(os.homedir())
    return SECRET_PATHS.map((p) => nodePath.join(home, p))
  }

  /** The real path of a project folder, refused when it is not inside a project root. */
  const confinedProject = async (project: unknown): Promise<string> => {
    if (typeof project !== 'string' || !project) throw new PathTraversalError('project is required')
    const p = resolveProjectPath(project)
    if (!nodePath.isAbsolute(p)) throw new PathTraversalError(`Project "${project}" is not an absolute path`)
    const real = await realpathNearest(p)
    if (!(await projectRoots()).some((r) => isWithin(r, real))) {
      throw new PathTraversalError(`Project "${project}" is not inside an org root`)
    }
    return real
  }

  /** The real path of an absolute path, refused outside the home dir and the project roots. */
  const confinedAbsolute = async (p: string): Promise<string> => {
    const real = await realpathNearest(nodePath.resolve(p))
    if (options.uploadsDir && isWithin(await realpathNearest(options.uploadsDir), real)) return real
    if (!(await readRoots()).some((r) => isWithin(r, real))) {
      throw new PathTraversalError(`Path "${p}" is outside the home directory and the org roots`)
    }
    if ((await secretRoots()).some((s) => isWithin(s, real))) {
      throw new PathTraversalError(`Path "${p}" holds credentials`)
    }
    return real
  }

  /** A path inside the project that is not the project folder itself (for delete and rename). */
  const entryInside = async (root: string, filePath: string): Promise<string> => {
    const resolved = await resolveInside(root, filePath)
    if (resolved === nodePath.resolve(root)) throw new PathTraversalError('The project folder itself cannot be changed')
    return resolved
  }

  // GET /api/files/browse?path=... — browse directories for folder picker
  router.get('/browse', (async (req, res) => {
    try {
      const requestedPath = (req.query.path as string) || os.homedir()
      let resolved: string
      try {
        resolved = await confinedAbsolute(requestedPath)
      } catch (err) {
        if (err instanceof PathTraversalError) {
          res.status(403).json({ error: err.message })
          return
        }
        throw err
      }
      const parent = nodePath.dirname(resolved)

      const dirEntries = await fs.readdir(resolved, { withFileTypes: true })
      const entries = dirEntries
        .filter((e) => e.isDirectory())
        .map((e) => ({ name: e.name, isDirectory: true }))
        .sort((a, b) => a.name.localeCompare(b.name))

      res.json({ path: resolved, parent: parent !== resolved ? parent : null, entries })
    } catch (err: any) {
      if (err.code === 'ENOENT') {
        res.status(404).json({ error: 'Directory not found' })
      } else if (err.code === 'EACCES') {
        res.status(403).json({ error: 'Permission denied' })
      } else {
        res.status(500).json({ error: err.message })
      }
    }
  }) as RequestHandler)

  // GET /api/files/roots — list all browsable top-level roots (orgs)
  router.get('/roots', ((_req, res) => {
    const roots = options.getRoots ? options.getRoots() : []
    res.json({ roots })
  }) as RequestHandler)

  // Resolve project param: if it looks like a UUID, try to resolve to path; otherwise use as-is
  function resolveProjectPath(project: string): string {
    if (resolveProject && /^[0-9a-f]{8}-/.test(project)) {
      return resolveProject(project)
    }
    return project
  }

  // POST /api/files/exists { paths } → { files } — which of these absolute (or ~/) paths are
  // regular files under the home dir. File chips ask about paths no file list knows.
  router.post('/exists', (async (req, res) => {
    const homeDir = os.homedir()
    const paths: unknown = req.body?.paths
    if (!Array.isArray(paths)) {
      res.status(400).json({ error: 'paths array required' })
      return
    }
    const asked = paths.filter((p): p is string => typeof p === 'string').slice(0, 200)
    const files: string[] = []
    await Promise.all(
      asked.map(async (p) => {
        try {
          const resolved = await confinedAbsolute(p.startsWith('~/') ? nodePath.join(homeDir, p.slice(2)) : p)
          if ((await fs.stat(resolved)).isFile()) files.push(p)
        } catch {
          /* missing, unreadable, or outside home and the org roots */
        }
      })
    )
    res.json({ files })
  }) as RequestHandler)

  // GET /api/files/workspace — list workspace files for file chip resolution.
  const sovereignWorkspace = (options.workspaceRoot ?? '').trim()
  router.get('/workspace', (async (_req, res) => {
    if (!sovereignWorkspace) {
      res.json({ entries: [] })
      return
    }
    try {
      // Deep enough for membranes/<id>/grants/opportunities/x.md; the runtime data dir
      // (logs, sessions, caches) is left out, so the list stays about 1k entries.
      const depth = 8
      const excluded = new Set((options.workspaceExclude ?? []).map((p) => nodePath.resolve(p)))
      const skip = new Set([
        'node_modules',
        '.git',
        'dist',
        'build',
        '.next',
        '.turbo',
        '__pycache__',
        '.state',
        'temp_outputs'
      ])
      interface Entry {
        name: string
        path: string
        isDirectory: boolean
      }
      const entries: Entry[] = []

      async function scan(dir: string, rel: string, d: number): Promise<void> {
        if (d <= 0) return
        let items: string[]
        try {
          items = await fs.readdir(dir)
        } catch {
          return
        }
        for (const name of items) {
          if (skip.has(name) || name.startsWith('.')) continue
          const full = nodePath.join(dir, name)
          const relPath = rel ? `${rel}/${name}` : name
          if (excluded.has(full)) continue
          try {
            const stat = await fs.stat(full)
            if (stat.isDirectory()) {
              entries.push({ name: relPath, path: full, isDirectory: true })
              await scan(full, relPath, d - 1)
            } else {
              entries.push({ name: relPath, path: full, isDirectory: false })
            }
          } catch {
            /* skip */
          }
        }
      }

      await scan(sovereignWorkspace, '', depth)
      res.json({ entries, basePath: sovereignWorkspace })
    } catch (err: any) {
      res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  // GET /api/files/search?root=<root id or path>&q=&limit= — quick-open file search within one browsable root.
  // A full or ~/ path (as agents write them, maybe with :line or :line:col) searches the root it is in with the
  // part after that root, and a readable file at that path comes first, whatever root it is in.
  const fileLists = createFileListCache({ list: options.listFiles })
  router.get('/search', (async (req, res) => {
    const want = String(req.query.root ?? '')
    const roots = options.getRoots ? options.getRoots() : []
    let root = roots.find((r) => r.id === want || r.path === want)
    if (!root) {
      res.status(400).json({ error: 'root must be one of /api/files/roots' })
      return
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200)
    let q = String(req.query.q ?? '')
    try {
      let exact: { rel: string; path: string; positions: number[] } | null = null
      const trimmed = q.trim()
      if (trimmed.startsWith('/') || trimmed.startsWith('~/')) {
        const abs = nodePath.resolve(
          (trimmed.startsWith('~/') ? nodePath.join(os.homedir(), trimmed.slice(2)) : trimmed).replace(
            /:\d+(?::\d+)?$/,
            ''
          )
        )
        const inRoot = roots
          .filter((r) => abs.startsWith(r.path.replace(/\/+$/, '') + '/'))
          .sort((a, b) => b.path.length - a.path.length)[0]
        if (inRoot) {
          root = inRoot
          q = abs.slice(inRoot.path.replace(/\/+$/, '').length + 1)
        }
        try {
          if ((await fs.stat(await confinedAbsolute(abs))).isFile())
            exact = { rel: inRoot ? q : abs, path: abs, positions: [] }
        } catch {
          /* missing, or outside home and the org roots */
        }
      }
      const searchRoot = root
      const { files, truncated } = await fileLists.get(searchRoot.path)
      const { matches, total } = searchFiles(files, q, limit)
      const found = matches.map((m) => ({
        rel: m.path,
        path: nodePath.join(searchRoot.path, m.path),
        positions: m.positions
      }))
      const results = exact ? [exact, ...found.filter((r) => r.path !== exact.path)].slice(0, limit) : found
      res.json({
        root: searchRoot,
        total: exact && !found.some((r) => r.path === exact.path) ? total + 1 : total,
        truncated,
        results
      })
    } catch (err: any) {
      res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  /**
   * Content for a preview. A binary file (known extension, or a NUL byte in its first 8 KB)
   * is never read: `content` is empty and `binary` is true, so no client holds a video or
   * archive as text. Images, video and audio load from /view instead.
   */
  const readForPreview = async (resolved: string, ext: string): Promise<{ content: string; binary: boolean }> => {
    let binary = BINARY_EXTS.has(ext)
    if (!binary) {
      const handle = await fs.open(resolved, 'r')
      try {
        const head = Buffer.alloc(8192)
        const { bytesRead } = await handle.read(head, 0, head.length, 0)
        binary = head.subarray(0, bytesRead).includes(0)
      } finally {
        await handle.close()
      }
    }
    if (binary) return { content: '', binary: true }
    return { content: await fs.readFile(resolved, 'utf-8'), binary: false }
  }

  // GET /api/files/read?path=... — read an absolute path under the home dir or an org root
  router.get('/read', (async (req, res) => {
    const filePath = req.query.path as string
    if (!filePath) {
      res.status(400).json({ error: 'path parameter required' })
      return
    }
    try {
      const resolved = await confinedAbsolute(filePath)
      const stat = await fs.stat(resolved)
      if (!stat.isFile()) {
        res.status(400).json({ error: 'Not a file' })
        return
      }
      const ext = nodePath.extname(resolved).toLowerCase()
      const { content, binary } = await readForPreview(resolved, ext)
      res.json({
        content,
        path: resolved,
        extension: ext.slice(1),
        size: stat.size,
        binary
      })
    } catch (err: any) {
      if (err instanceof PathTraversalError) res.status(403).json({ error: err.message })
      else if (err.code === 'ENOENT') res.status(404).json({ error: 'File not found' })
      else if (err.code === 'EACCES') res.status(403).json({ error: 'Permission denied' })
      else res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  // GET /api/files/workspace/read?path=... — read a workspace file by absolute path
  // Accepts ~/... paths (expanded to the server process's home directory).
  // Restricted to files under the user's home directory.
  router.get('/workspace/read', (async (req, res) => {
    const homeDir = os.homedir()
    let filePath = req.query.path as string
    if (!filePath) {
      res.status(400).json({ error: 'path parameter required' })
      return
    }
    // Expand ~/... to absolute
    if (filePath.startsWith('~/')) filePath = nodePath.join(homeDir, filePath.slice(2))
    let resolved: string
    try {
      resolved = await confinedAbsolute(filePath)
    } catch (err: any) {
      res.status(err instanceof PathTraversalError ? 403 : 500).json({ error: err.message })
      return
    }
    try {
      const stat = await fs.stat(resolved)
      const ext = nodePath.extname(resolved).toLowerCase()
      const { content, binary } = await readForPreview(resolved, ext)
      res.json({ content, path: resolved, extension: ext.slice(1), size: stat.size, binary })
    } catch (err: any) {
      res.status(404).json({ error: err.message })
    }
  }) as RequestHandler)

  // GET /api/files/tree?path=...&project=...
  router.get('/tree', (async (req, res) => {
    const dirPath = req.query.path as string | undefined
    const project = req.query.project as string | undefined
    if (!project) {
      res.status(400).json({ error: 'project parameter is required' })
      return
    }
    try {
      const root = await confinedProject(project)
      const targetPath = dirPath ? await resolveInside(root, dirPath) : root
      const nodes = await buildTree(targetPath)
      res.json(nodes)
    } catch (err: any) {
      res.status(err instanceof PathTraversalError ? 403 : 500).json({ error: err.message })
    }
  }) as RequestHandler)

  // Content-type lookup for raw file serving
  const CONTENT_TYPE_MAP: Record<string, string> = {
    '.html': 'text/html',
    '.htm': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.json': 'application/json',
    '.xml': 'application/xml',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.bmp': 'image/bmp',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.gz': 'application/gzip',
    '.tar': 'application/x-tar',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.flac': 'audio/flac',
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.ogv': 'video/ogg',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.ts': 'text/plain',
    '.tsx': 'text/plain',
    '.jsx': 'text/plain',
    '.yaml': 'text/yaml',
    '.yml': 'text/yaml',
    '.toml': 'text/plain',
    '.sh': 'text/plain',
    '.py': 'text/plain',
    '.rs': 'text/plain',
    '.go': 'text/plain',
    '.rb': 'text/plain',
    '.sql': 'text/plain',
    '.log': 'text/plain',
    '.env': 'text/plain'
  }

  /** A page a browser would run (HTML, SVG, XHTML in XML) runs in an opaque origin, never with Sovereign's. */
  const setContentGuard = (res: Parameters<RequestHandler>[1], ext: string): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    if (ext === '.html' || ext === '.htm' || ext === '.svg' || ext === '.xml') {
      res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-popups allow-forms allow-modals')
    }
  }

  // GET /api/files/view/<absolute path> — serve a file under the home dir with its own
  // content type, for chips and the file viewer to render HTML and images. The path
  // sits in the URL path (not a query), so a page's relative links (its .json, CSS,
  // images) resolve to the files beside it. HTML, SVG and XML carry a CSP sandbox: they run
  // in an opaque origin, never with Sovereign's, even when opened in their own tab.
  router.get(/^\/view(\/.+)$/, (async (req, res) => {
    const homeDir = os.homedir()
    let resolved: string
    try {
      let p = decodeURIComponent((req.params as Record<string, string>)[0])
      // Chips may carry ~/ paths when the client does not know the home dir yet.
      if (p.startsWith('/~/')) p = nodePath.join(homeDir, p.slice(3))
      resolved = nodePath.resolve(p)
    } catch {
      res.status(400).json({ error: 'bad path' })
      return
    }
    try {
      resolved = await confinedAbsolute(resolved)
    } catch (err: any) {
      res.status(err instanceof PathTraversalError ? 403 : 500).json({ error: err.message })
      return
    }
    try {
      const stat = await fs.stat(resolved)
      if (!stat.isFile()) {
        res.status(400).json({ error: 'Not a file' })
        return
      }
      const ext = nodePath.extname(resolved).toLowerCase()
      const contentType = CONTENT_TYPE_MAP[ext] || 'application/octet-stream'
      res.setHeader('Content-Type', contentType.startsWith('text/') ? `${contentType}; charset=utf-8` : contentType)
      res.setHeader('Accept-Ranges', 'bytes')
      setContentGuard(res, ext)
      // A <video> or <audio> seeks and streams with Range requests: one byte range, answered 206.
      const range = parseByteRange(req.headers.range, stat.size)
      if (range === 'unsatisfiable') {
        res.status(416).setHeader('Content-Range', `bytes */${stat.size}`)
        res.end()
        return
      }
      const { createReadStream } = await import('node:fs')
      if (range) {
        res.status(206)
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`)
        res.setHeader('Content-Length', range.end - range.start + 1)
        createReadStream(resolved, { start: range.start, end: range.end }).pipe(res)
        return
      }
      res.setHeader('Content-Length', stat.size)
      createReadStream(resolved).pipe(res)
    } catch (err: any) {
      res.status(err.code === 'ENOENT' ? 404 : 500).json({ error: err.message })
    }
  }) as RequestHandler)

  // GET /api/files/raw?path=...&project=...&download=1
  router.get('/raw', (async (req, res) => {
    const filePath = req.query.path as string | undefined
    const project = req.query.project as string | undefined
    const download = req.query.download === '1'
    if (!project) {
      res.status(400).json({ error: 'project parameter is required' })
      return
    }
    if (!filePath) {
      res.status(400).json({ error: 'path parameter is required' })
      return
    }
    try {
      const fullPath = await resolveInside(await confinedProject(project), filePath)
      const stat = await fs.stat(fullPath)
      if (!stat.isFile()) {
        res.status(400).json({ error: 'Not a file' })
        return
      }
      const ext = nodePath.extname(fullPath).toLowerCase()
      const contentType = CONTENT_TYPE_MAP[ext] || 'application/octet-stream'
      const baseName = nodePath.basename(fullPath)
      res.setHeader('Content-Type', contentType)
      res.setHeader('Content-Length', stat.size)
      setContentGuard(res, ext)
      if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="${baseName}"`)
      } else {
        res.setHeader('Content-Disposition', 'inline')
      }
      const { createReadStream } = await import('node:fs')
      createReadStream(fullPath).pipe(res)
    } catch (err: any) {
      if (err instanceof PathTraversalError) {
        res.status(403).json({ error: err.message })
        return
      }
      if (err.code === 'ENOENT') {
        res.status(404).json({ error: 'File not found' })
        return
      }
      res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  // GET /api/files?path=...&project=...
  router.get('/', (async (req, res) => {
    const filePath = req.query.path as string | undefined
    const project = req.query.project as string | undefined
    if (!project) {
      res.status(400).json({ error: 'project parameter is required' })
      return
    }
    if (!filePath) {
      res.status(400).json({ error: 'path parameter is required' })
      return
    }
    try {
      const content = await fileService.readFile(await confinedProject(project), filePath)
      res.json(content)
    } catch (err: any) {
      if (err instanceof PathTraversalError) {
        res.status(403).json({ error: err.message })
        return
      }
      res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  // PUT /api/files
  router.put('/', (async (req, res) => {
    const { path: filePath, project, content } = req.body ?? {}
    if (!project) {
      res.status(400).json({ error: 'project parameter is required' })
      return
    }
    if (!filePath) {
      res.status(400).json({ error: 'path parameter is required' })
      return
    }
    try {
      await fileService.writeFile(await confinedProject(project), filePath, content ?? '')
      res.json({ ok: true })
    } catch (err: any) {
      if (err instanceof PathTraversalError) {
        res.status(403).json({ error: err.message })
        return
      }
      res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  // POST /api/files/create — create a new file or directory
  router.post('/create', (async (req, res) => {
    const { project, path: filePath, type } = req.body ?? {}
    if (!project || !filePath) {
      res.status(400).json({ error: 'project and path required' })
      return
    }
    try {
      const resolved = await entryInside(await confinedProject(project), filePath)
      // Folders above it are made; the entry itself must be new, so a name in use never loses its content.
      await fs.mkdir(nodePath.dirname(resolved), { recursive: true })
      if (type === 'directory') await fs.mkdir(resolved)
      else await fs.writeFile(resolved, '', { encoding: 'utf-8', flag: 'wx' })
      res.json({ ok: true })
    } catch (err: any) {
      if (err instanceof PathTraversalError) {
        res.status(403).json({ error: err.message })
        return
      }
      if (err.code === 'EEXIST') {
        res.status(409).json({ error: alreadyExists(nodePath.basename(filePath)) })
        return
      }
      res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  // POST /api/files/rename — rename a file or directory
  router.post('/rename', (async (req, res) => {
    const { project, oldPath, newName } = req.body ?? {}
    if (!project || !oldPath || !newName) {
      res.status(400).json({ error: 'project, oldPath, and newName required' })
      return
    }
    try {
      const root = await confinedProject(project)
      const resolvedOld = await entryInside(root, oldPath)
      const newPath = nodePath.join(nodePath.dirname(oldPath), newName)
      const resolvedNew = await entryInside(root, newPath)
      // Never over another entry. The same entry by another case (on a case-blind disk) is no clash.
      const target = await lstatOrNull(resolvedNew)
      if (target) {
        const source = await fs.lstat(resolvedOld)
        if (source.ino !== target.ino || source.dev !== target.dev) {
          res.status(409).json({ error: alreadyExists(nodePath.basename(newPath)) })
          return
        }
      }
      await fs.rename(resolvedOld, resolvedNew)
      res.json({ ok: true, newPath })
    } catch (err: any) {
      if (err instanceof PathTraversalError) {
        res.status(403).json({ error: err.message })
        return
      }
      res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  // POST /api/files/delete — delete a file or directory
  router.post('/delete', (async (req, res) => {
    const { project, path: filePath } = req.body ?? {}
    if (!project || !filePath) {
      res.status(400).json({ error: 'project and path required' })
      return
    }
    try {
      const resolved = await entryInside(await confinedProject(project), filePath)
      const stat = await fs.stat(resolved)
      if (stat.isDirectory()) {
        await fs.rm(resolved, { recursive: true })
      } else {
        await fs.unlink(resolved)
      }
      res.json({ ok: true })
    } catch (err: any) {
      if (err instanceof PathTraversalError) {
        res.status(403).json({ error: err.message })
        return
      }
      res.status(500).json({ error: err.message })
    }
  }) as RequestHandler)

  // POST /api/files/upload?project=<root>&dir=<folder in it; none = the root>&clash=refuse|replace|keep
  // Multipart, field `files`. Each file streams to a hidden temp file in the folder, then takes its name. A name in
  // use refuses the whole upload (409, `clashes`) unless `clash` says replace it or keep both ("a (1).txt").
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES
  router.post('/upload', (async (req, res) => {
    const project = req.query.project
    const dir = typeof req.query.dir === 'string' ? req.query.dir : ''
    const clash = req.query.clash ?? 'refuse'
    if (clash !== 'refuse' && clash !== 'replace' && clash !== 'keep') {
      res.status(400).json({ error: 'clash must be refuse, replace or keep' })
      return
    }
    let root: string
    let target: string
    try {
      root = await confinedProject(project)
      target = dir ? await resolveInside(root, dir) : root
      if (!(await fs.stat(target)).isDirectory()) throw Object.assign(new Error('not a folder'), { code: 'ENOTDIR' })
    } catch (err: any) {
      if (err instanceof PathTraversalError) res.status(403).json({ error: err.message })
      else if (err.code === 'ENOENT' || err.code === 'ENOTDIR') res.status(404).json({ error: 'Folder not found' })
      else res.status(500).json({ error: err.message })
      return
    }

    const receive = multer({
      storage: multer.diskStorage({
        destination: target,
        filename: (_req, _file, cb) => cb(null, `${UPLOAD_TEMP_PREFIX}${randomUUID()}`)
      }),
      limits: { fileSize: maxUploadBytes },
      // Browsers send the file name as UTF-8.
      defParamCharset: 'utf8'
    }).array('files')
    const received = await new Promise<unknown>((resolve) => receive(req, res, resolve))
    if (received) {
      // multer has removed what it wrote.
      if (received instanceof multer.MulterError && received.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `A file is larger than ${formatLimit(maxUploadBytes)}` })
      } else res.status(400).json({ error: (received as Error).message })
      return
    }
    const files = (req.files as Express.Multer.File[] | undefined) ?? []
    const finalPath = (name: string) => resolveInside(root, nodePath.join(dir, name))

    /** Give each temp file its name; the answer to send. */
    const place = async (): Promise<[number, object]> => {
      if (!files.length) return [400, { error: 'No files in the upload' }]
      const bad = files.find((f) => !isPlainName(f.originalname))
      if (bad) return [400, { error: `“${bad.originalname}” is not a file name` }]
      // A folder is never replaced; with `refuse`, nothing is written while any name is in use.
      const clashes: string[] = []
      for (const f of files) {
        const there = await lstatOrNull(await finalPath(f.originalname))
        if (there?.isDirectory() && clash !== 'keep')
          return [409, { error: `A folder named “${f.originalname}” is already there` }]
        if (there && !clashes.includes(f.originalname)) clashes.push(f.originalname)
      }
      if (clashes.length && clash === 'refuse') return [409, { error: alreadyExists(clashes[0]!), clashes }]
      const placed: Array<{ name: string; path: string; size: number }> = []
      for (const f of files) {
        let name = f.originalname
        if (clash === 'keep')
          for (let n = 1; await lstatOrNull(await finalPath(name)); n++) name = numbered(f.originalname, n)
        await fs.rename(f.path, await finalPath(name))
        placed.push({ name, path: nodePath.join(dir, name), size: f.size })
      }
      return [200, { files: placed }]
    }
    const [status, body] = await place().catch((err: any): [number, object] => [
      err instanceof PathTraversalError ? 403 : 500,
      { error: err.message }
    ])
    // The temp files not placed go before the answer, so the folder is as the answer says.
    await Promise.all(files.map((f) => fs.rm(f.path, { force: true })))
    res.status(status).json(body)
  }) as RequestHandler)

  return router
}

/**
 * The largest file one upload takes. No config sets it yet (the chat upload route has a limit of its own), so this
 * is a constant: 2 GiB.
 */
export const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 ** 3

const alreadyExists = (name: string) => `“${name}” already exists`

const lstatOrNull = (p: string) =>
  fs.lstat(p).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null
    throw err
  })

/** One name in one folder: no separator, not `.` or `..`, at most 255 bytes. */
const isPlainName = (name: string): boolean =>
  !!name && name !== '.' && name !== '..' && !/[/\\\0]/.test(name) && Buffer.byteLength(name) <= 255

/** "a.txt" with n = 2 is "a (2).txt"; a dot file or a name with no extension takes the number at its end. */
export function numbered(name: string, n: number): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`
}

const formatLimit = (bytes: number): string =>
  bytes >= 1024 ** 3
    ? `${+(bytes / 1024 ** 3).toFixed(1)} GB`
    : bytes >= 1024 ** 2
      ? `${+(bytes / 1024 ** 2).toFixed(1)} MB`
      : `${bytes} bytes`
