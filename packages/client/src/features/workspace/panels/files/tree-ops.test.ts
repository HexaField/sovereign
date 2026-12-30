// The file tree's operations (`tree-ops.ts`): new file and folder, rename, delete and upload, against a fake server.
import { describe, it, expect, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { createTreeOps, type TreeOpsApi, type UploadResult } from './tree-ops.js'
import type { TreeFolder } from './file-ops.js'

function setup(listing: Record<string, string[]> = {}, existing: string[] = []) {
  const [active, setActive] = createSignal<string | null>(null)
  let finish: (r: UploadResult) => void = () => {}
  const api = {
    create: vi.fn(async () => null as string | null),
    rename: vi.fn(async () => null as string | null),
    remove: vi.fn(async () => null as string | null),
    existing: vi.fn(async (paths: string[]) => paths.filter((p) => existing.includes(p))),
    upload: vi.fn((_req: Parameters<TreeOpsApi['upload']>[0], onProgress: (l: number, t: number) => void) => {
      onProgress(5, 10)
      return { done: new Promise<UploadResult>((r) => (finish = r)), abort: vi.fn() }
    })
  }
  const deps = {
    roots: () => [{ path: '/w' }],
    activePath: active,
    namesIn: (f: TreeFolder) => listing[f.dir] ?? [],
    expand: vi.fn(),
    changed: vi.fn(),
    opened: vi.fn(),
    moved: vi.fn(),
    removed: vi.fn(),
    api
  }
  const ops = createTreeOps(deps)
  return { ops, deps, api, setActive, finish: (r: UploadResult) => finish(r) }
}

const file = (path: string) => ({ rootPath: '/w', path, type: 'file' as const })
const dir = (path: string) => ({ rootPath: '/w', path, type: 'directory' as const })
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('tree ops: new file and folder', () => {
  it('goes into the picked folder, beside the picked file, or beside the open file', () => {
    const { ops, setActive } = setup()
    expect(ops.target()).toEqual({ rootPath: '/w', dir: '' })
    setActive('/w/docs/a.md')
    expect(ops.target()).toEqual({ rootPath: '/w', dir: 'docs' })
    ops.select(dir('src'))
    expect(ops.target()).toEqual({ rootPath: '/w', dir: 'src' })
    ops.select(file('src/lib/x.ts'))
    expect(ops.target()).toEqual({ rootPath: '/w', dir: 'src/lib' })
  })

  it('a refused name stays in the box with its reason; a good one is made, shown and opened', async () => {
    const { ops, deps, api } = setup({ src: ['a.ts'] })
    ops.select(dir('src'))
    ops.startCreate('file')
    expect(deps.expand).toHaveBeenCalledWith({ rootPath: '/w', dir: 'src' })
    expect(await ops.commit('a.ts')).toBe(false)
    expect(ops.editError()).toBe('“a.ts” already exists')
    expect(api.create).not.toHaveBeenCalled()
    expect(await ops.commit(' b.ts ')).toBe(true)
    expect(api.create).toHaveBeenCalledWith('/w', 'src/b.ts', 'file')
    expect(ops.editing()).toBeNull()
    expect(deps.changed).toHaveBeenCalledWith('/w/src/b.ts')
    expect(deps.opened).toHaveBeenCalledWith('/w/src/b.ts')
    expect(ops.selected()).toEqual(file('src/b.ts'))
  })

  it('a folder is made but nothing opens; the server’s refusal shows in the box', async () => {
    const { ops, deps, api } = setup()
    ops.startCreate('directory')
    expect(await ops.commit('lib')).toBe(true)
    expect(api.create).toHaveBeenCalledWith('/w', 'lib', 'directory')
    expect(deps.opened).not.toHaveBeenCalled()
    api.create.mockResolvedValueOnce('“x” already exists')
    ops.startCreate('file')
    expect(await ops.commit('x')).toBe(false)
    expect(ops.editError()).toBe('“x” already exists')
    ops.cancelEdit()
    expect(ops.editing()).toBeNull()
    expect(ops.editError()).toBeNull()
  })
})

describe('tree ops: rename', () => {
  it('renames in place; open files follow; the same name changes nothing', async () => {
    const { ops, deps, api } = setup({ src: ['a.ts', 'b.ts'] })
    ops.startRename(file('src/a.ts'))
    expect(await ops.commit('b.ts')).toBe(false)
    expect(await ops.commit('a.ts')).toBe(true)
    expect(api.rename).not.toHaveBeenCalled()
    ops.startRename(dir('src'))
    expect(await ops.commit('lib')).toBe(true)
    expect(api.rename).toHaveBeenCalledWith('/w', 'src', 'lib')
    expect(deps.moved).toHaveBeenCalledWith('/w/src', '/w/lib')
    expect(deps.changed).toHaveBeenCalledWith('/w/lib')
    expect(ops.selected()).toEqual(dir('lib'))
  })

  it('a root cannot be renamed or deleted', () => {
    const { ops } = setup()
    ops.startRename(dir(''))
    ops.askDelete(dir(''))
    expect(ops.editing()).toBeNull()
    expect(ops.deleting()).toBeNull()
  })
})

describe('tree ops: delete', () => {
  it('asks first; confirmed, it deletes, closes open files in it and drops a selection inside', async () => {
    const { ops, deps, api } = setup()
    ops.select(file('src/a.ts'))
    ops.askDelete(dir('src'))
    expect(ops.deleting()).toEqual(dir('src'))
    await ops.confirmDelete()
    expect(api.remove).toHaveBeenCalledWith('/w', 'src')
    expect(deps.removed).toHaveBeenCalledWith('/w/src')
    expect(ops.deleting()).toBeNull()
    expect(ops.selected()).toBeNull()
  })

  it('a cancel deletes nothing; a failure shows', async () => {
    const { ops, api } = setup()
    ops.askDelete(file('a'))
    ops.cancelDelete()
    await ops.confirmDelete()
    expect(api.remove).not.toHaveBeenCalled()
    api.remove.mockResolvedValueOnce('Permission denied')
    ops.askDelete(file('a'))
    await ops.confirmDelete()
    expect(ops.opError()).toBe('Permission denied')
  })
})

describe('tree ops: upload', () => {
  const f = (name: string, size = 10) => new File(['x'.repeat(size)], name)

  it('sends straight away when no name is taken, shows progress, then refreshes the folder', async () => {
    const { ops, api, deps, finish } = setup()
    ops.select(dir('in'))
    void ops.upload([f('a.txt'), f('b.txt')])
    await tick()
    expect(api.existing).toHaveBeenCalledWith(['/w/in/a.txt', '/w/in/b.txt'])
    expect(api.upload.mock.calls[0]![0]).toMatchObject({ rootPath: '/w', dir: 'in', clash: 'refuse' })
    expect(ops.uploads()).toMatchObject([{ names: ['a.txt', 'b.txt'], loaded: 5, total: 10, error: null }])
    finish({ ok: true })
    await tick()
    expect(ops.uploads()).toEqual([])
    expect(deps.changed).toHaveBeenCalledWith('/w/in/a.txt')
  })

  it('a taken name asks first: cancel sends nothing, keep both or replace sends with that answer', async () => {
    const { ops, api } = setup({}, ['/w/a.txt'])
    await ops.upload([f('a.txt'), f('new.txt')])
    expect(ops.clash()?.names).toEqual(['a.txt'])
    expect(api.upload).not.toHaveBeenCalled()
    ops.resolveClash(null)
    expect(api.upload).not.toHaveBeenCalled()
    await ops.upload([f('a.txt')])
    ops.resolveClash('keep')
    expect(api.upload.mock.calls[0]![0].clash).toBe('keep')
    expect(ops.clash()).toBeNull()
  })

  it('an error stays on its line until dismissed; a clash the server found asks then', async () => {
    const { ops, finish } = setup()
    void ops.upload([f('big.bin')])
    await tick()
    finish({ ok: false, error: 'A file is larger than 2 GB' })
    await tick()
    expect(ops.uploads()[0]!.error).toBe('A file is larger than 2 GB')
    ops.dismissUpload(ops.uploads()[0]!.id)
    expect(ops.uploads()).toEqual([])

    void ops.upload([f('a.txt')])
    await tick()
    finish({ ok: false, error: 'exists', clashes: ['a.txt'] })
    await tick()
    expect(ops.uploads()).toEqual([])
    expect(ops.clash()?.names).toEqual(['a.txt'])
  })

  it('dismissing an upload under way stops it', async () => {
    const { ops, api } = setup()
    void ops.upload([f('a.txt')])
    await tick()
    const { abort } = api.upload.mock.results[0]!.value
    ops.dismissUpload(ops.uploads()[0]!.id)
    expect(abort).toHaveBeenCalled()
  })
})
