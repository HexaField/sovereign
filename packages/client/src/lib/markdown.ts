// Markdown rendering with link, image customization, and workspace-aware file chips

import DOMPurify from 'dompurify'
import { apiFetch } from './api.js'
import { marked } from 'marked'
import { createSignal } from 'solid-js'
import { activeWorkspace } from '../features/workspace/store.js'

const renderer = new marked.Renderer()

// External links get target="_blank" and rel="noopener noreferrer"
renderer.link = ({ href, text }) => {
  const isExternal = href?.startsWith('http://') || href?.startsWith('https://')
  const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : ''
  return `<a href="${href ?? ''}"${attrs}>${text}</a>`
}

// Images get max-width and rounded corners
renderer.image = ({ href, text }) => {
  return `<img src="${href ?? ''}" alt="${text ?? ''}" style="max-width: 100%; border-radius: 0.375rem;" />`
}

marked.setOptions({ renderer, breaks: true, gfm: true })

// ── Workspace file cache (reactive) ─────────────────────────────────────

/** Reactive version counter — increments when workspace files finish loading */
const [wsFilesVersion, setWsFilesVersion] = createSignal(0)

/** Set of known workspace filenames and relative paths */
let workspaceFiles: Set<string> | null = null
let workspaceFilesLoading = false

/** Map filename → full absolute path */
let workspaceFilePaths: Map<string, string> = new Map()

/** Reverse map: full absolute path → relative display name */
let absoluteToRelative: Map<string, string> = new Map()

/** Last workspace path we loaded files for */
let lastWorkspacePath: string | null = null

/** Add `/api/files/workspace` entries (relative name + absolute path) to the chip caches. */
function indexWorkspaceEntries(entries: Array<{ name: string; path: string; isDirectory?: boolean }>): void {
  workspaceFiles ??= new Set()
  for (const e of entries) {
    if (e.isDirectory) continue
    const relPath = e.name
    workspaceFiles.add(relPath)
    if (!workspaceFilePaths.has(relPath)) workspaceFilePaths.set(relPath, e.path)
    absoluteToRelative.set(e.path, relPath)
    // Also store the bare filename (first wins)
    const bareName = relPath.split('/').pop() || relPath
    if (!workspaceFilePaths.has(bareName)) {
      workspaceFiles.add(bareName)
      workspaceFilePaths.set(bareName, e.path)
    }
  }
}

/** Tests only: replace the chip caches with these workspace entries. */
export function setWorkspaceFilesForTests(entries: Array<{ name: string; path: string }>): void {
  workspaceFiles = new Set()
  workspaceFilePaths = new Map()
  absoluteToRelative = new Map()
  cachedHomeDir = null
  checkedPaths.clear()
  indexWorkspaceEntries(entries)
  setWsFilesVersion((v) => v + 1)
}

async function loadWorkspaceFiles(): Promise<void> {
  const ws = activeWorkspace()
  if (!ws) return

  // Check if we need to reload (workspace changed)
  const wsPath = ws.orgId
  if (wsPath === lastWorkspacePath && workspaceFiles) return
  if (workspaceFilesLoading) return

  workspaceFilesLoading = true
  lastWorkspacePath = wsPath

  try {
    workspaceFiles = new Set()
    workspaceFilePaths = new Map()
    absoluteToRelative = new Map()

    // Workspace files (membranes, memory, etc.) first, in one request, and chip them at once: the
    // project trees below come one request per project (80 in a large org), many seconds on a phone.
    try {
      const wsRes = await apiFetch('/api/files/workspace')
      if (wsRes.ok) {
        const wsData = await wsRes.json()
        indexWorkspaceEntries(wsData.entries || [])
        setWsFilesVersion((v) => v + 1)
      }
    } catch {
      /* ignore */
    }

    // Load files from each project in the workspace
    const projectsRes = await apiFetch(`/api/orgs/${encodeURIComponent(ws.orgId)}/projects`)
    if (!projectsRes.ok) return
    const projects: Array<{ id: string; name: string; repoPath: string }> = await projectsRes.json()

    for (const project of projects) {
      try {
        const res = await apiFetch(`/api/files/tree?project=${encodeURIComponent(project.id)}&path=.&depth=4`)
        if (!res.ok) continue
        const tree = await res.json()

        function walkTree(entries: any[], prefix: string) {
          for (const entry of entries) {
            if (entry.type === 'directory' || entry.isDirectory) {
              if (['node_modules', '.git', 'dist', 'build', '.next', '.turbo', '__pycache__'].includes(entry.name))
                continue
              const subPath = prefix ? `${prefix}/${entry.name}` : entry.name
              if (entry.children) walkTree(entry.children, subPath)
            } else {
              const relPath = prefix ? `${prefix}/${entry.name}` : entry.name
              const absPath = entry.path || `${project.repoPath}/${relPath}`

              workspaceFiles!.add(relPath)
              workspaceFilePaths.set(relPath, absPath)
              absoluteToRelative.set(absPath, relPath)

              // Also store bare filename for short references (first wins)
              if (!workspaceFilePaths.has(entry.name)) {
                workspaceFiles!.add(entry.name)
                workspaceFilePaths.set(entry.name, absPath)
              }
            }
          }
        }

        const entries = tree.entries || tree.children || (Array.isArray(tree) ? tree : [])
        walkTree(entries, '')
      } catch {
        /* skip failed projects */
      }
    }

    setWsFilesVersion((v) => v + 1)
  } catch {
    /* ignore — will render without chips */
  } finally {
    workspaceFilesLoading = false
  }
}

// Kick off loading
loadWorkspaceFiles()

/** Refresh the cache (call after workspace change or periodically) */
export function refreshWorkspaceFiles(): void {
  workspaceFiles = null
  workspaceFilesLoading = false
  lastWorkspacePath = null
  cachedHomeDir = null
  loadWorkspaceFiles()
}

// ── Tilde expansion ─────────────────────────────────────────────────────

/** Cached home directory, derived from workspace file paths.
 *  Falls back to null if no absolute paths have been loaded yet. */
let cachedHomeDir: string | null = null

function getHomeDir(): string | null {
  if (cachedHomeDir) return cachedHomeDir
  // Derive from any cached absolute path matching /home/<user>/ or /Users/<user>/
  for (const absPath of absoluteToRelative.keys()) {
    const m = absPath.match(/^(\/(?:home|Users)\/[^/]+)\//)
    if (m) {
      cachedHomeDir = m[1]
      return cachedHomeDir
    }
  }
  return null
}

/** Expand a `~/...` path to its absolute form, or return as-is if no home dir known. */
function expandTilde(p: string): string {
  if (!p.startsWith('~/')) return p
  const home = getHomeDir()
  return home ? home + p.slice(1) : p
}

// ── File chip injection ──────────────────────────────────────────────────

// ── Paths no file list knows ───────────────────────────────────────────────
// The file lists cover the workspace and project trees only. Any other absolute or ~/ path
// (an org's .specs, another repo) is checked once with the server, in a batch; the answer
// is cached and a found file re-renders as a chip.

/** Path as written → is it a file (undefined = not asked yet). */
const checkedPaths = new Map<string, boolean>()
const pendingPaths = new Set<string>()
let checkTimer: ReturnType<typeof setTimeout> | null = null

function queuePathCheck(path: string): void {
  if (pendingPaths.has(path)) return
  pendingPaths.add(path)
  checkTimer ??= setTimeout(flushPathChecks, 50)
}

/** Wait before asking again after a failed check (server restarting or unreachable). */
const RECHECK_MS = 5000

async function flushPathChecks(): Promise<void> {
  checkTimer = null
  const paths = [...pendingPaths].slice(0, 200)
  let answered = false
  try {
    const res = await apiFetch('/api/files/exists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths })
    })
    if (!res.ok) return
    const found = new Set<string>(((await res.json()) as { files?: string[] }).files ?? [])
    for (const p of paths) checkedPaths.set(p, found.has(p))
    answered = true
    if (found.size) setWsFilesVersion((v) => v + 1)
  } catch {
    /* server unreachable: the paths stay pending and are asked again below */
  } finally {
    // A cached render does not ask again, so unanswered paths stay pending until the server answers.
    if (answered) for (const p of paths) pendingPaths.delete(p)
    if (pendingPaths.size) checkTimer ??= setTimeout(flushPathChecks, answered ? 50 : RECHECK_MS)
  }
}

/** Chip for an absolute or ~/ path: a known file, or one the server confirmed; else null. */
function chipForAbsolutePath(path: string): string | null {
  const absPath = expandTilde(path)
  const relPath = absoluteToRelative.get(absPath)
  if (relPath) return makeChip(absPath, relPath)
  const exists = checkedPaths.get(path)
  if (exists === undefined) queuePathCheck(path)
  if (!exists) return null
  const home = getHomeDir()
  const display = home && absPath.startsWith(home + '/') ? '~' + absPath.slice(home.length) : path
  return makeChip(absPath, display)
}

function makeChip(filePath: string, displayName: string): string {
  return `<span class="file-chip" data-file-path="${filePath}" title="${filePath}">📄 ${displayName}<button class="file-chip-copy" data-copy-path="${filePath}" title="Copy path">⧉</button></span>`
}

/** The chip agent replies use, for a file the caller already knows exists (an upload): `label` is what it shows. */
export function renderFileChip(filePath: string, label: string): string {
  return makeChip(escapeHtml(filePath), escapeHtml(label))
}

let cachedFilenameRe: RegExp | null = null
let cachedFilenameReVersion = -1

/** Build regex matching workspace filenames, longest first (cached) */
function buildFilenameRe(): RegExp | null {
  if (!workspaceFiles || workspaceFiles.size === 0) return null
  const v = wsFilesVersion()
  if (cachedFilenameReVersion === v && cachedFilenameRe) return cachedFilenameRe
  const names = [...workspaceFiles].sort((a, b) => b.length - a.length)
  const escaped = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  cachedFilenameRe = new RegExp('`?(' + escaped.join('|') + ')`?', 'g')
  cachedFilenameReVersion = v
  return cachedFilenameRe
}

/** Wrap detected file paths and workspace filenames in clickable chips */
function injectFileChips(html: string): string {
  let result = html

  // Phase 0: markdown links [label](path) → <a href="path">label</a>
  // Also handles [label](file:///path) file:// URIs.
  // Explicit markdown links are always chipped when they resolve to a local path
  // (author intent is unambiguous). Unknown external hrefs stay as <a> links.
  result = result.replace(/<a\s+href="([^"]*)"(?:[^>]*)>([\s\S]*?)<\/a>/gi, (match, href: string, inner: string) => {
    // Skip external + mailto + anchor links
    if (/^(https?|mailto|ftp):\/\//i.test(href) || href.startsWith('#')) return match

    // Decode any percent-encoded characters (marked may encode spaces etc.)
    let filePath: string
    try {
      filePath = decodeURIComponent(href)
    } catch {
      filePath = href
    }

    // Strip file:// scheme variants
    if (filePath.startsWith('file:///'))
      filePath = filePath.slice(7) // file:///abs → /abs
    else if (filePath.startsWith('file://localhost/'))
      filePath = filePath.slice(16) // file://localhost/abs → /abs
    else if (filePath.startsWith('file://')) filePath = filePath.slice(7) // file://abs (malformed but seen)

    // Expand ~/... to absolute path
    if (filePath.startsWith('~/')) filePath = expandTilde(filePath)

    // Strip inner HTML tags for display text
    const displayText = inner.replace(/<[^>]+>/g, '').trim() || filePath.split('/').pop() || filePath

    // Absolute or ~/... path — chip unconditionally (explicit link intent;
    // /api/files/read handles any path). ~/... paths that couldn't be expanded
    // (no cached home dir yet) still get chipped with the tilde form — the
    // click handler resolves them server-side.
    if (filePath.startsWith('/') || filePath.startsWith('~/')) {
      const relPath = absoluteToRelative.get(filePath)
      return makeChip(filePath, displayText || relPath || filePath.split('/').pop() || filePath)
    }

    // Relative path (e.g. membranes/personal/CONTEXT.md)
    if (workspaceFilePaths.has(filePath)) {
      return makeChip(workspaceFilePaths.get(filePath)!, displayText)
    }

    // Bare filename with no directory component
    if (!filePath.includes('/') && workspaceFilePaths.has(filePath)) {
      return makeChip(workspaceFilePaths.get(filePath)!, displayText)
    }

    return match
  })

  // Phase 1: absolute and ~/... paths — only chip if file exists in workspace cache
  result = result.replace(
    /(<(?:a|code|pre)[^>]*>[\s\S]*?<\/(?:a|code|pre)>)|(?<![="'(])(~?\/([\w.+-]+\/)*[\w.+-]+\.\w{1,10})(?![="')\w])/gi,
    (match, tag, path) => {
      if (tag) return tag
      if (!path) return match
      return chipForAbsolutePath(path) ?? match
    }
  )

  // Phase 2a: an absolute or ~/ path filling a whole code span (Phase 1 skips code spans).
  result = result.replace(/<code>\s*(~?\/[^<\s]+)\s*<\/code>/gi, (match, path: string) => {
    return chipForAbsolutePath(path) ?? match
  })

  // Phase 2: workspace filenames in <code> tags and plain text
  if (workspaceFiles && workspaceFiles.size > 0) {
    const filenameRe = buildFilenameRe()
    if (filenameRe) {
      // Replace <code>FILENAME</code> (a relative path or bare name) with chips
      result = result.replace(/<code>([^<]+)<\/code>/gi, (_match, inner) => {
        const trimmed = inner.trim()
        if (workspaceFiles!.has(trimmed)) {
          const fullPath = workspaceFilePaths.get(trimmed) || trimmed
          return makeChip(fullPath, trimmed)
        }
        return _match
      })

      // Bare filenames in plain text (skip existing tags)
      result = result.replace(/(<(?:a|code|pre|span)[^>]*>[\s\S]*?<\/(?:a|code|pre|span)>)/gi, '\x00$1\x00')
      const parts = result.split('\x00')
      result = parts
        .map((part) => {
          if (part.startsWith('<')) return part
          return part.replace(filenameRe, (_match, name) => {
            if (!workspaceFiles!.has(name)) return _match
            const fullPath = workspaceFilePaths.get(name) || name
            return makeChip(fullPath, name)
          })
        })
        .join('')
    }
  }

  return result
}

/** URL pattern used for link injection inside inline code spans. */
const CODE_URL_RE = /https?:\/\/[^\s<>"'`]+/g

/**
 * Wrap bare URLs that appear inside inline `<code>` spans in clickable `<a>`
 * tags. The `<code>` wrapper is preserved so hover-copy and code styling still
 * apply. Fenced code blocks (`<pre>`) are never modified.
 *
 * HTML entities in the matched URL (e.g. `&amp;` from marked's escaping) are
 * decoded before use as the `href` so the browser receives a clean URL, while
 * the visible text keeps the escaped form and renders correctly.
 */
function injectCodeLinks(html: string): string {
  // Protect <pre> blocks — never linkify fenced code
  const preSlots: string[] = []
  let result = html.replace(/<pre[\s\S]*?<\/pre>/gi, (m) => {
    preSlots.push(m)
    return `\x01PRE${preSlots.length - 1}\x01`
  })

  // Wrap bare URLs inside inline <code> spans
  result = result.replace(/<code([^>]*)>([\s\S]*?)<\/code>/gi, (match, attrs: string, inner: string) => {
    // Skip content that already has child elements (file chips, links, etc.)
    if (inner.includes('<')) return match
    const linked = inner.replace(CODE_URL_RE, (rawUrl) => {
      // Trim trailing punctuation that is unlikely to be part of the URL
      const trimmed = rawUrl.replace(/[.,;:!?)}\]]+$/, '')
      if (!trimmed) return rawUrl
      // Decode HTML entities for the href so the browser gets the real URL
      const href = trimmed
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
      return `<a href="${href}" target="_blank" rel="noopener noreferrer">${trimmed}</a>`
    })
    if (linked === inner) return match
    return `<code${attrs}>${linked}</code>`
  })

  // Restore <pre> blocks
  result = result.replace(/\x01PRE(\d+)\x01/g, (_, i) => preSlots[Number(i)])
  return result
}

const renderCache = new Map<string, { version: number; html: string }>()
const RENDER_CACHE_MAX = 512

/**
 * Convert markdown text to HTML.
 */
export function renderMarkdown(text: string): string {
  const version = wsFilesVersion()
  const cached = renderCache.get(text)
  if (cached && cached.version === version) return cached.html
  try {
    let html = marked.parse(text, { async: false }) as string
    html = injectFileChips(html)
    html = injectCodeLinks(html)
    if (renderCache.size >= RENDER_CACHE_MAX) {
      const first = renderCache.keys().next().value
      if (first !== undefined) renderCache.delete(first)
    }
    renderCache.set(text, { version, html })
    return html
  } catch {
    return escapeHtml(text)
  }
}

/**
 * Strip thinking blocks from message content.
 */
export function stripThinkingBlocks(text: string): string {
  if (!text) return text

  const codeSlots: string[] = []
  let protected_ = text.replace(/(`{1,})([\s\S]*?)\1/g, (m) => {
    codeSlots.push(m)
    return `\x00CODE${codeSlots.length - 1}\x00`
  })

  protected_ = protected_.replace(/<(think(?:ing)?|thought|antthinking)[^>]*>[\s\S]*?<\/\1>/gi, '')
  protected_ = protected_.replace(/<details\s+class="thinking">[\s\S]*?<\/details>/gi, '')
  protected_ = protected_.replace(/<(?:think(?:ing)?|thought|antthinking)[^>]*>[\s\S]*$/gi, '')
  protected_ = protected_.replace(/<details\s+class="thinking">[\s\S]*$/gi, '')
  protected_ = protected_.replace(/<\/(?:think(?:ing)?|thought|antthinking)[^>]*>/gi, '')

  return protected_.replace(/\x00CODE(\d+)\x00/g, (_, i) => codeSlots[Number(i)]).trim()
}

export function escapeHtml(text: string): string {
  if (typeof document === 'undefined') {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }
  const div = document.createElement('div')
  div.textContent = text
  return div.innerHTML
}

/** Remove script, event handlers, javascript: URLs and every other active
 *  content from rendered HTML. DOMPurify, not regexes: remote issue bodies
 *  and files are untrusted, and pattern stripping misses nested or unclosed
 *  tags, iframes, objects and SVG handlers. */
export function sanitizeHtml(html: string): string {
  if (!html) return ''
  return DOMPurify.sanitize(html, { ADD_ATTR: ['target'] })
}

/** Process raw markdown text into sanitized HTML — the only safe way to
 *  render markdown (files, remote issue bodies, chat) into innerHTML. */
export function processMarkdown(text: string): string {
  if (!text) return ''
  return sanitizeHtml(renderMarkdown(text))
}
