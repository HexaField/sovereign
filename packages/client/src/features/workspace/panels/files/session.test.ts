import { describe, it, expect, vi } from 'vitest'
import { createFileSession, type FileSessionDeps } from './session.js'
import type { FileData } from './api.js'

const file = (path: string, content: string): FileData => ({ path, content, size: content.length, binary: false })

/** A read whose responses the test releases by hand, in any order. */
function manualReads() {
  const pending = new Map<string, { resolve: (d: FileData) => void; reject: (e: Error) => void; signal: AbortSignal }>()
  const read: FileSessionDeps['read'] = (path, signal) =>
    new Promise<FileData>((resolve, reject) => {
      pending.set(path, { resolve, reject, signal })
    })
  return {
    read,
    respond: (path: string, content: string) => pending.get(path)!.resolve(file(path, content)),
    fail: (path: string, message: string) => pending.get(path)!.reject(new Error(message)),
    signal: (path: string) => pending.get(path)!.signal
  }
}

function session(over: Partial<FileSessionDeps> = {}) {
  const deps: FileSessionDeps = {
    read: async (p) => file(p, `content of ${p}`),
    write: vi.fn(async () => {}),
    confirmDiscard: vi.fn(() => true),
    ...over
  }
  return { s: createFileSession(deps), deps }
}

describe('file session: opening files quickly', () => {
  it('a slow response for an earlier file does not replace the file opened last', async () => {
    const reads = manualReads()
    const { s } = session({ read: reads.read })
    const a = s.load('/r/a.ts')
    const b = s.load('/r/b.ts')
    reads.respond('/r/b.ts', 'B')
    await b
    expect(s.data()?.path).toBe('/r/b.ts')
    expect(s.loading()).toBe(false)

    reads.respond('/r/a.ts', 'A')
    await a
    expect(s.path()).toBe('/r/b.ts')
    expect(s.data()?.content).toBe('B')
    expect(s.draft()).toBe('B')
    expect(s.loading()).toBe(false)
  })

  it('aborts the earlier request and ignores its failure', async () => {
    const reads = manualReads()
    const { s } = session({ read: reads.read })
    const a = s.load('/r/a.ts')
    const b = s.load('/r/b.ts')
    expect(reads.signal('/r/a.ts').aborted).toBe(true)
    reads.fail('/r/a.ts', 'boom')
    await a
    expect(s.error()).toBeNull()
    expect(s.loading()).toBe(true)
    reads.respond('/r/b.ts', 'B')
    await b
    expect(s.loading()).toBe(false)
  })

  it('reports the failure of the file opened last', async () => {
    const { s } = session({
      read: async () => {
        throw new Error('Failed to load file: Not Found')
      }
    })
    await s.load('/r/missing.ts')
    expect(s.error()).toBe('Failed to load file: Not Found')
    expect(s.loading()).toBe(false)
  })
})

describe('file session: unsaved edits', () => {
  it('is clean after a load and dirty after an edit; undoing the edit makes it clean again', async () => {
    const { s } = session()
    await s.load('/r/a.ts')
    expect(s.dirty()).toBe(false)
    s.edit('changed')
    expect(s.dirty()).toBe(true)
    s.edit('content of /r/a.ts')
    expect(s.dirty()).toBe(false)
  })

  it('leaving a clean file asks nothing', async () => {
    const { s, deps } = session()
    await s.load('/r/a.ts')
    expect(s.confirmLeave()).toBe(true)
    expect(deps.confirmDiscard).not.toHaveBeenCalled()
  })

  it('leaving a file with unsaved edits asks first, and keeps the edits when the user says no', async () => {
    const confirmDiscard = vi.fn(() => false)
    const { s } = session({ confirmDiscard })
    await s.load('/r/a.ts')
    s.setMode('edit')
    s.edit('my work')
    expect(s.confirmLeave()).toBe(false)
    expect(confirmDiscard).toHaveBeenCalledWith('/r/a.ts')
    expect(s.draft()).toBe('my work')
    expect(s.dirty()).toBe(true)
    expect(s.mode()).toBe('edit')
  })

  it('drops the edits when the user agrees, so a following load does not ask again', async () => {
    const confirmDiscard = vi.fn(() => true)
    const { s } = session({ confirmDiscard })
    await s.load('/r/a.ts')
    s.edit('my work')
    expect(s.confirmLeave()).toBe(true)
    expect(s.dirty()).toBe(false)
    await s.load('/r/b.ts')
    expect(confirmDiscard).toHaveBeenCalledTimes(1)
    expect(s.draft()).toBe('content of /r/b.ts')
  })

  it('a load never carries the old draft into the new file, even before the response arrives', async () => {
    const reads = manualReads()
    const { s } = session({ read: reads.read })
    const a = s.load('/r/a.ts')
    reads.respond('/r/a.ts', 'A')
    await a
    s.edit('edited A')
    const b = s.load('/r/b.ts')
    expect(s.dirty()).toBe(false)
    reads.respond('/r/b.ts', 'B')
    await b
    expect(s.draft()).toBe('B')
  })

  it('save writes the draft and marks it clean; typing during the save stays dirty', async () => {
    let finish!: () => void
    const write = vi.fn(() => new Promise<void>((r) => (finish = r)))
    const { s } = session({ write })
    await s.load('/r/a.ts')
    s.edit('v1')
    const saving = s.save()
    expect(s.saving()).toBe(true)
    s.edit('v2')
    finish()
    await saving
    expect(write).toHaveBeenCalledWith('/r/a.ts', 'v1')
    expect(s.saving()).toBe(false)
    expect(s.dirty()).toBe(true)
    const second = s.save()
    finish()
    await second
    expect(write).toHaveBeenLastCalledWith('/r/a.ts', 'v2')
    expect(s.dirty()).toBe(false)
  })

  it('a failed save keeps the edits and shows the error', async () => {
    const { s } = session({
      write: async () => {
        throw new Error('Failed to save: Forbidden')
      }
    })
    await s.load('/r/a.ts')
    s.edit('mine')
    await s.save()
    expect(s.error()).toBe('Failed to save: Forbidden')
    expect(s.dirty()).toBe(true)
    expect(s.draft()).toBe('mine')
  })

  it('save does nothing without edits', async () => {
    const { s, deps } = session()
    await s.load('/r/a.ts')
    await s.save()
    expect(deps.write).not.toHaveBeenCalled()
  })

  it('a read that fails keeps nothing of the last file, so saving writes nothing under the new path', async () => {
    const read: FileSessionDeps['read'] = async (p) => {
      if (p === '/r/missing.ts') throw new Error('Failed to load file: Not Found')
      return file(p, 'A')
    }
    const { s, deps } = session({ read })
    await s.load('/r/a.ts')
    await s.load('/r/missing.ts')
    expect(s.path()).toBe('/r/missing.ts')
    expect(s.data()).toBeNull()
    expect(s.draft()).toBe('')
    expect(s.dirty()).toBe(false)
    s.edit('typed')
    await s.save()
    expect(deps.write).not.toHaveBeenCalled()
  })

  it('a save finishing after another file loaded leaves the new file clean', async () => {
    let finish!: () => void
    const write = vi.fn(() => new Promise<void>((r) => (finish = r)))
    const { s } = session({ write })
    await s.load('/r/a.ts')
    s.edit('edited a')
    const saving = s.save()
    await s.load('/r/b.ts')
    finish()
    await saving
    expect(s.draft()).toBe('content of /r/b.ts')
    expect(s.dirty()).toBe(false)
    expect(s.saving()).toBe(false)
  })

  it('clear forgets the file (deleted on disk)', async () => {
    const { s } = session()
    await s.load('/r/a.ts')
    s.clear()
    expect(s.path()).toBeNull()
    expect(s.data()).toBeNull()
    expect(s.dirty()).toBe(false)
  })
})

describe('file session: the file renamed in the tree', () => {
  it('keeps its content, edits and mode under the new path, and saves there', async () => {
    const { s, deps } = session()
    await s.load('/r/a.ts')
    s.setMode('edit')
    s.edit('changed')
    s.relocate('/r/b.ts')
    expect(s.path()).toBe('/r/b.ts')
    expect(s.draft()).toBe('changed')
    expect(s.dirty()).toBe(true)
    expect(s.mode()).toBe('edit')
    await s.save()
    expect(deps.write).toHaveBeenCalledWith('/r/b.ts', 'changed')
  })
})
