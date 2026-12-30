// The file tree's naming rules and texts (`file-ops.ts`): where a new entry goes, which names are refused, what the
// delete and clash dialogs say, and the upload line.
import { describe, it, expect } from 'vitest'
import {
  clashText,
  deleteText,
  entryOf,
  folderFor,
  nameError,
  renameSelection,
  uploadLabel,
  type TreeEntry
} from './file-ops.js'

const roots = [{ path: '/w/a' }, { path: '/w/a/nested' }, { path: '/w/b' }]
const file = (path: string, rootPath = '/w/a'): TreeEntry => ({ rootPath, path, type: 'file' })
const dir = (path: string, rootPath = '/w/a'): TreeEntry => ({ rootPath, path, type: 'directory' })

describe('file ops: where a new file, folder or upload goes', () => {
  it('a folder takes it inside; a file, beside it; nothing picked, the first root', () => {
    expect(folderFor(dir('src/lib'), roots)).toEqual({ rootPath: '/w/a', dir: 'src/lib' })
    expect(folderFor(file('src/lib/x.ts'), roots)).toEqual({ rootPath: '/w/a', dir: 'src/lib' })
    expect(folderFor(file('top.md'), roots)).toEqual({ rootPath: '/w/a', dir: '' })
    expect(folderFor(dir('', '/w/b'), roots)).toEqual({ rootPath: '/w/b', dir: '' })
    expect(folderFor(null, roots)).toEqual({ rootPath: '/w/a', dir: '' })
    expect(folderFor(null, [])).toBeNull()
  })

  it('an open file is an entry of the root that holds it, the nested root first', () => {
    expect(entryOf('/w/a/src/x.ts', roots)).toEqual(file('src/x.ts'))
    expect(entryOf('/w/a/nested/n.md', roots)).toEqual(file('n.md', '/w/a/nested'))
    expect(entryOf('/elsewhere/x', roots)).toBeNull()
    expect(entryOf(null, roots)).toBeNull()
  })
})

describe('file ops: names', () => {
  it('refuses an empty name, a separator, . and .., and a name in use', () => {
    expect(nameError('  ', [])).toBe('Enter a name')
    expect(nameError('a/b', [])).toBe('A name can’t contain / or \\')
    expect(nameError('a\\b', [])).toBe('A name can’t contain / or \\')
    expect(nameError('..', [])).toBe('“..” can’t be used as a name')
    expect(nameError('x.ts', ['x.ts', 'y.ts'])).toBe('“x.ts” already exists')
    expect(nameError(' new.ts ', ['x.ts'])).toBeNull()
  })

  it('a rename may keep its own name or change its case', () => {
    expect(nameError('x.ts', ['x.ts'], 'x.ts')).toBeNull()
    expect(nameError('X.ts', ['x.ts'], 'x.ts')).toBeNull()
    expect(nameError('y.ts', ['x.ts', 'y.ts'], 'x.ts')).toBe('“y.ts” already exists')
  })

  it('a rename selects a file’s name without its extension, a folder’s whole name', () => {
    expect(renameSelection('notes.draft.md', 'file')).toEqual([0, 11])
    expect(renameSelection('.env', 'file')).toEqual([0, 4])
    expect(renameSelection('Makefile', 'file')).toEqual([0, 8])
    expect(renameSelection('v1.2', 'directory')).toEqual([0, 4])
  })
})

describe('file ops: texts', () => {
  it('the delete dialog names the item, and says a folder goes with its contents', () => {
    expect(deleteText(file('src/a.ts'))).toEqual({ title: 'Delete “a.ts”?', body: 'This can’t be undone.' })
    expect(deleteText(dir('src'))).toEqual({
      title: 'Delete “src”?',
      body: 'Everything in it is deleted too. This can’t be undone.'
    })
  })

  it('the clash dialog names one file, counts several', () => {
    expect(clashText(['a.txt'])).toEqual({ title: '“a.txt” already exists', body: 'Replace it, or keep both?' })
    expect(clashText(['a.txt', 'b.txt'])).toEqual({
      title: '2 files already exist',
      body: 'Replace them, or keep both?'
    })
  })

  it('the upload line names one file, counts several, and shows the percent sent', () => {
    expect(uploadLabel(['a.txt'], 0, 0)).toBe('Uploading a.txt…')
    expect(uploadLabel(['a.txt'], 450, 1000)).toBe('Uploading a.txt… 45%')
    expect(uploadLabel(['a', 'b', 'c'], 1000, 1000)).toBe('Uploading 3 files… 100%')
  })
})
