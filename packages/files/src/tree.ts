import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { FileTreeNode } from './types.js'

export interface BuildTreeOptions {
  exclude?: string[]
}

/** The name start of a file `POST /api/files/upload` is still writing; the tree never lists one. */
export const UPLOAD_TEMP_PREFIX = '.sovereign-upload-'

export async function buildTree(dirPath: string, opts?: BuildTreeOptions): Promise<FileTreeNode[]> {
  const exclude = opts?.exclude ?? ['.git']
  const entries = await fs.readdir(dirPath, { withFileTypes: true })

  const nodes: FileTreeNode[] = []
  for (const entry of entries) {
    if (exclude.includes(entry.name) || entry.name.startsWith(UPLOAD_TEMP_PREFIX)) continue

    const entryPath = path.join(dirPath, entry.name)
    let isDir = entry.isDirectory()
    let isFile = entry.isFile()

    // Handle symlinks
    if (entry.isSymbolicLink()) {
      try {
        const stat = await fs.stat(entryPath)
        isDir = stat.isDirectory()
        isFile = stat.isFile()
      } catch {
        // Broken symlink — skip
        continue
      }
    }

    if (isDir) {
      nodes.push({
        name: entry.name,
        path: entry.name,
        type: 'directory'
      })
    } else if (isFile) {
      const stat = await fs.stat(entryPath)
      nodes.push({
        name: entry.name,
        path: entry.name,
        type: 'file',
        size: stat.size
      })
    }
  }

  // Sort: directories first, then alphabetically within each group
  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  return nodes
}
