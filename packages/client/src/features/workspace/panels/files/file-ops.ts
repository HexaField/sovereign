// The file tree's naming rules and texts: where a new file, folder or upload goes, which names are refused,
// and what the delete, clash and upload lines say. Pure functions; `tree-ops.ts` holds the state.

/** An entry of the tree: `path` is relative to its root, '' for the root itself. */
export interface TreeEntry {
  rootPath: string
  path: string
  type: 'file' | 'directory'
}

/** A folder of the tree: `dir` is relative to its root, '' for the root itself. */
export interface TreeFolder {
  rootPath: string
  dir: string
}

export const parentOf = (rel: string): string => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')
export const baseName = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1)
export const joinRel = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name)
export const absOf = (rootPath: string, rel: string): string => (rel ? `${rootPath}/${rel}` : rootPath)

/** Where a new entry goes: inside a folder, beside a file, or in the first root when nothing is picked. */
export function folderFor(entry: TreeEntry | null, roots: { path: string }[]): TreeFolder | null {
  if (entry) return { rootPath: entry.rootPath, dir: entry.type === 'directory' ? entry.path : parentOf(entry.path) }
  return roots[0] ? { rootPath: roots[0].path, dir: '' } : null
}

/** The file at `absPath` as an entry of the root holding it (the deepest root, when roots nest). */
export function entryOf(absPath: string | null, roots: { path: string }[]): TreeEntry | null {
  if (!absPath) return null
  const root = roots.filter((r) => absPath.startsWith(r.path + '/')).sort((a, b) => b.path.length - a.path.length)[0]
  return root ? { rootPath: root.path, path: absPath.slice(root.path.length + 1), type: 'file' } : null
}

/** Why `raw` cannot name an entry among `siblings`; null when it can. A rename passes its `current` name. */
export function nameError(raw: string, siblings: string[], current?: string): string | null {
  const name = raw.trim()
  if (!name) return 'Enter a name'
  if (/[/\\]/.test(name)) return 'A name can’t contain / or \\'
  if (name === '.' || name === '..') return `“${name}” can’t be used as a name`
  if (current !== undefined && name.toLowerCase() === current.toLowerCase()) return null
  if (siblings.includes(name)) return `“${name}” already exists`
  return null
}

/** The part of a name a rename selects first: a file's name without its extension, a folder's whole name. */
export function renameSelection(name: string, type: TreeEntry['type']): [number, number] {
  const dot = name.lastIndexOf('.')
  return [0, type === 'file' && dot > 0 ? dot : name.length]
}

export function deleteText(entry: TreeEntry): { title: string; body: string } {
  const name = baseName(entry.path) || entry.rootPath
  return {
    title: `Delete “${name}”?`,
    body:
      entry.type === 'directory' ? 'Everything in it is deleted too. This can’t be undone.' : 'This can’t be undone.'
  }
}

export function clashText(names: string[]): { title: string; body: string } {
  return names.length === 1
    ? { title: `“${names[0]}” already exists`, body: 'Replace it, or keep both?' }
    : { title: `${names.length} files already exist`, body: 'Replace them, or keep both?' }
}

export function uploadLabel(names: string[], loaded: number, total: number): string {
  const what = names.length === 1 ? names[0] : `${names.length} files`
  return total > 0 ? `Uploading ${what}… ${Math.round((loaded / total) * 100)}%` : `Uploading ${what}…`
}
