// The file panel's calls to the server's file routes.
import { apiFetch } from '../../../../lib/api.js'

export interface FileNode {
  name: string
  path: string
  type: 'file' | 'directory'
  children?: FileNode[]
  size?: number
  gitStatus?: string
}

export interface FileData {
  path: string
  content: string
  size: number
  /** The server sent no content: the file is binary (video, archive…) and loads from /api/files/view. */
  binary: boolean
  language?: string
}

export interface FileRoot {
  id: string
  name: string
  path: string
}

export async function fetchRoots(): Promise<FileRoot[]> {
  try {
    const res = await apiFetch('/api/files/roots')
    if (!res.ok) return []
    const data = await res.json()
    return data.roots ?? []
  } catch {
    return []
  }
}

export async function fetchTree(projectPath: string): Promise<FileNode[]> {
  const res = await apiFetch(`/api/files/tree?project=${encodeURIComponent(projectPath)}`)
  if (!res.ok) return []
  return res.json()
}

export async function fetchSubtree(projectPath: string, dirPath: string): Promise<FileNode[]> {
  const res = await apiFetch(
    `/api/files/tree?project=${encodeURIComponent(projectPath)}&path=${encodeURIComponent(dirPath)}`
  )
  if (!res.ok) return []
  return res.json()
}

export async function readFile(filePath: string, signal?: AbortSignal): Promise<FileData> {
  const res = await apiFetch(`/api/files/read?path=${encodeURIComponent(filePath)}`, { signal })
  if (!res.ok) throw new Error(`Failed to load file: ${res.statusText}`)
  return res.json()
}

export async function saveFile(filePath: string, content: string): Promise<void> {
  // Write via the absolute-path route: project = dirname, path = relative filename
  const dir = filePath.substring(0, filePath.lastIndexOf('/'))
  const rel = filePath.substring(filePath.lastIndexOf('/') + 1)
  const res = await apiFetch('/api/files', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: rel, project: dir, content })
  })
  if (!res.ok) throw new Error(`Failed to save: ${res.statusText}`)
}

const postJson = (path: string, body: unknown) =>
  apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export const createEntry = (project: string, path: string, type: 'file' | 'directory') =>
  postJson('/api/files/create', { project, path, type })

export const renameEntry = (project: string, oldPath: string, newName: string) =>
  postJson('/api/files/rename', { project, oldPath, newName })

export const deleteEntry = (project: string, path: string) => postJson('/api/files/delete', { project, path })
