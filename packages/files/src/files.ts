import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { EventBus } from '@sovereign/core'
import type { FileContent } from './types.js'

const LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.json': 'json',
  '.md': 'markdown',
  '.html': 'html',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.xml': 'xml',
  '.svg': 'xml',
  '.py': 'python',
  '.rb': 'ruby',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.c': 'c',
  '.cpp': 'cpp',
  '.h': 'c',
  '.hpp': 'cpp',
  '.sh': 'shell',
  '.bash': 'shell',
  '.zsh': 'shell',
  '.sql': 'sql',
  '.graphql': 'graphql',
  '.toml': 'toml',
  '.ini': 'ini',
  '.env': 'plaintext',
  '.txt': 'plaintext',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.astro': 'astro',
  '.dockerfile': 'dockerfile'
}

const BINARY_EXTENSIONS = new Set([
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
  '.eot',
  '.otf',
  '.zip',
  '.gz',
  '.tar',
  '.bz2',
  '.7z',
  '.pdf',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.webm'
])

export function detectLanguage(filePath: string): string | undefined {
  const ext = path.extname(filePath).toLowerCase()
  const basename = path.basename(filePath).toLowerCase()
  if (basename === 'dockerfile') return 'dockerfile'
  if (basename === 'makefile') return 'makefile'
  return LANGUAGE_MAP[ext]
}

function isBinary(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())
}

export function validatePath(repoRoot: string, filePath: string): string {
  const resolved = path.resolve(repoRoot, filePath)
  if (!resolved.startsWith(path.resolve(repoRoot) + path.sep) && resolved !== path.resolve(repoRoot)) {
    throw new PathTraversalError(`Path "${filePath}" is outside the project repository`)
  }
  return resolved
}

export class PathTraversalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PathTraversalError'
  }
}

/** `p` is `base` or lies below it. Both absolute and normalized. */
export function isWithin(base: string, p: string): boolean {
  if (p === base) return true
  return p.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}

/**
 * The real path of `p` with symlinks resolved: the deepest part that exists
 * goes through realpath, the missing rest is appended unchanged.
 */
export async function realpathNearest(p: string): Promise<string> {
  const abs = path.resolve(p)
  try {
    return await fs.realpath(abs)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
    const parent = path.dirname(abs)
    if (parent === abs) return abs
    return path.join(await realpathNearest(parent), path.basename(abs))
  }
}

/**
 * `filePath` resolved against `root`, refused when it leaves the root: by
 * `../`, by an absolute path, or through a symlink that points out of it.
 * Returns the path as asked (not the symlink target), so an operation on a
 * link inside the root acts on the link.
 */
export async function resolveInside(root: string, filePath: string): Promise<string> {
  const lexical = validatePath(root, filePath)
  const realRoot = await realpathNearest(root)
  if (!isWithin(realRoot, await realpathNearest(lexical))) {
    throw new PathTraversalError(`Path "${filePath}" leaves the project through a symlink`)
  }
  return lexical
}

export interface FileService {
  readFile(repoRoot: string, filePath: string): Promise<FileContent>
  writeFile(repoRoot: string, filePath: string, content: string): Promise<void>
  deleteFile(repoRoot: string, filePath: string): Promise<void>
}

export function createFileService(bus: EventBus): FileService {
  return {
    async readFile(repoRoot: string, filePath: string): Promise<FileContent> {
      const resolved = await resolveInside(repoRoot, filePath)
      const stat = await fs.stat(resolved)
      const binary = isBinary(filePath)
      const buffer = await fs.readFile(resolved)
      const content = binary ? buffer.toString('base64') : buffer.toString('utf-8')
      const encoding = binary ? ('base64' as const) : ('utf-8' as const)
      const language = detectLanguage(filePath)

      return {
        path: filePath,
        content,
        encoding,
        size: stat.size,
        ...(language ? { language } : {})
      }
    },

    async writeFile(repoRoot: string, filePath: string, content: string): Promise<void> {
      const resolved = await resolveInside(repoRoot, filePath)
      let isNew = false
      try {
        await fs.access(resolved)
      } catch {
        isNew = true
      }
      await fs.mkdir(path.dirname(resolved), { recursive: true })
      await fs.writeFile(resolved, content, 'utf-8')
      if (isNew) {
        bus.emit({
          type: 'file.created',
          timestamp: new Date().toISOString(),
          source: 'file-service',
          payload: { repoRoot, path: filePath }
        })
      }
    },

    async deleteFile(repoRoot: string, filePath: string): Promise<void> {
      const resolved = await resolveInside(repoRoot, filePath)
      await fs.unlink(resolved)
      bus.emit({
        type: 'file.deleted',
        timestamp: new Date().toISOString(),
        source: 'file-service',
        payload: { repoRoot, path: filePath }
      })
    }
  }
}
