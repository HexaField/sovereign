// The file panel's calls to the server's file routes.
import { BASE, apiFetch } from '../../../../lib/api.js'
import type { UploadResult } from './tree-ops.js'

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

/** The server's `{error}` text, or a plain one. */
const errorOf = (status: number, text: string): string => {
  try {
    const error = (JSON.parse(text) as { error?: unknown }).error
    if (typeof error === 'string' && error) return error
  } catch {
    /* not JSON */
  }
  return status === 0 ? 'The server could not be reached' : `Failed (${status})`
}

/** A change to the tree: null when done, else the error to show. */
async function treeChange(path: string, body: unknown): Promise<string | null> {
  try {
    const res = await postJson(path, body)
    return res.ok ? null : errorOf(res.status, await res.text())
  } catch {
    return errorOf(0, '')
  }
}

export const createEntry = (project: string, path: string, type: 'file' | 'directory') =>
  treeChange('/api/files/create', { project, path, type })

export const renameEntry = (project: string, oldPath: string, newName: string) =>
  treeChange('/api/files/rename', { project, oldPath, newName })

export const deleteEntry = (project: string, path: string) => treeChange('/api/files/delete', { project, path })

/** Which of these absolute paths are files already. */
export async function existingFiles(paths: string[]): Promise<string[]> {
  const res = await postJson('/api/files/exists', { paths })
  if (!res.ok) throw new Error(`exists: ${res.status}`)
  return ((await res.json()) as { files: string[] }).files
}

/**
 * Send files into `dir` of `project` (`POST /api/files/upload`). XHR, not fetch: fetch reports no upload progress.
 * `clash` says what a taken name does: refuse (409 with `clashes`), replace, or keep both.
 */
export function uploadFiles(
  req: { project: string; dir: string; files: File[]; clash: 'refuse' | 'replace' | 'keep' },
  onProgress: (loaded: number, total: number) => void
): { done: Promise<UploadResult>; abort: () => void } {
  const xhr = new XMLHttpRequest()
  const query = new URLSearchParams({ project: req.project, dir: req.dir, clash: req.clash })
  const done = new Promise<UploadResult>((resolve) => {
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded, e.total)
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve({ ok: true })
      let clashes: string[] | undefined
      try {
        clashes = (JSON.parse(xhr.responseText) as { clashes?: string[] }).clashes
      } catch {
        /* not JSON */
      }
      resolve({ ok: false, error: errorOf(xhr.status, xhr.responseText), clashes })
    }
    xhr.onerror = () => resolve({ ok: false, error: 'The upload failed: the connection was lost' })
    xhr.onabort = () => resolve({ ok: false, error: 'Upload stopped' })
  })
  xhr.open('POST', `${BASE}api/files/upload?${query}`)
  const form = new FormData()
  for (const file of req.files) form.append('files', file, file.name)
  xhr.send(form)
  return { done, abort: () => xhr.abort() }
}
