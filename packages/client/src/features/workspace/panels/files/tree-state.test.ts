// @vitest-environment jsdom
// The tree's answer to file changes: which `/api/files/tree` requests it costs.
import { createRoot } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setPersistedExpandedDirs } from '../../store.js'
import { findNode } from '../file-tree.js'
import { createFileTreeState } from './tree-state.js'

const ROOT = '/home/u/workspaces/org'

const dir = (name: string) => ({ name, path: name, type: 'directory' })
const file = (name: string) => ({ name, path: name, type: 'file' })

/** The server's folders, by root-relative path ('' = top level). */
let folders: Record<string, object[]>
/** The folders asked for since the last `asked.length = 0`. */
let asked: string[]
/** Folders whose request fails at the network. */
let broken: Set<string>
/** While true, tree requests wait for `release`. */
let held: boolean
let waiting: Array<() => void>
let dispose: () => void

const release = async () => {
  held = false
  waiting.splice(0).forEach((resolve) => resolve())
  await vi.advanceTimersByTimeAsync(0)
}
const settle = () => vi.advanceTimersByTimeAsync(5000)

async function fakeFetch(input: string) {
  const url = new URL(input, 'http://localhost')
  if (url.pathname.endsWith('/api/files/roots'))
    return { ok: true, json: async () => ({ roots: [{ id: 'org', name: 'org', path: ROOT }] }) }
  const path = url.searchParams.get('path') ?? ''
  asked.push(path)
  if (held) await new Promise<void>((resolve) => waiting.push(resolve))
  if (broken.has(path)) throw new TypeError('Failed to fetch')
  const listing = structuredClone(folders[path] ?? [])
  return { ok: true, json: async () => listing }
}

/** A tree whose root is open, with `expanded` folders open and loaded. */
async function openTree(expanded: string[]) {
  setPersistedExpandedDirs(expanded.map((d) => `${ROOT}:${d}`))
  const tree = createRoot((d) => {
    dispose = d
    return createFileTreeState(() => null)
  })
  await settle()
  asked.length = 0
  return tree
}

const change = (tree: ReturnType<typeof createFileTreeState>, rel: string) => tree.fileChanged(`${ROOT}/${rel}`)
const namesIn = (tree: ReturnType<typeof createFileTreeState>, rel: string) =>
  findNode(tree.nodesOf(ROOT), rel)?.children?.map((n) => n.name)

describe('file tree — file changes', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    folders = {
      '': [dir('app'), dir('lib'), file('README.md')],
      app: [dir('src'), file('a.ts')],
      'app/src': [file('main.ts')],
      lib: [dir('deep'), file('l.ts')],
      'lib/deep': [file('d.ts')]
    }
    asked = []
    broken = new Set()
    held = false
    waiting = []
    vi.stubGlobal('fetch', vi.fn(fakeFetch))
  })

  afterEach(() => {
    dispose()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('costs no request for changes in collapsed or unloaded folders (regression: a request storm)', async () => {
    const tree = await openTree(['app'])
    for (let i = 0; i < 200; i++) {
      change(tree, `lib/deep/f${i}.ts`)
      change(tree, `lib/f${i}.ts`)
      change(tree, `app/src/f${i}.ts`)
      change(tree, `other/repo/target/f${i}`)
    }
    tree.fileChanged('/home/u/elsewhere/x')
    await settle()
    expect(asked).toEqual([])
  })

  it('fetches each affected shown folder once for a burst of changes', async () => {
    const tree = await openTree(['app'])
    folders.app = [dir('src'), file('a.ts'), file('b.ts')]
    for (let i = 0; i < 100; i++) {
      change(tree, `app/f${i}.ts`)
      change(tree, `lib/deep/f${i}.ts`)
    }
    change(tree, 'new.md')
    change(tree, 'README.md')
    await settle()
    expect(asked).toEqual(['', 'app'])
    expect(namesIn(tree, 'app')).toEqual(['src', 'a.ts', 'b.ts'])
  })

  it('expandTo opens and loads every folder down to the one asked for; namesIn lists what it loaded', async () => {
    const tree = await openTree([])
    expect(tree.namesIn(ROOT, '')).toEqual(['app', 'lib', 'README.md'])
    expect(tree.namesIn(ROOT, 'lib/deep')).toEqual([])
    tree.expandTo(ROOT, 'lib/deep')
    await settle()
    expect(tree.isExpanded(ROOT, 'lib')).toBe(true)
    expect(tree.isExpanded(ROOT, 'lib/deep')).toBe(true)
    expect(tree.namesIn(ROOT, 'lib/deep')).toEqual(['d.ts'])
  })

  it('keeps open subfolders loaded when it refreshes their parents', async () => {
    const tree = await openTree(['app', 'app/src'])
    change(tree, 'app/b.ts')
    change(tree, 'new.md')
    await settle()
    expect(asked).toEqual(['', 'app'])
    expect(namesIn(tree, 'app/src')).toEqual(['main.ts'])
  })

  it('fetches a folder exactly once more for changes that arrive while it is being fetched', async () => {
    const tree = await openTree(['app'])
    held = true
    change(tree, 'app/b.ts')
    await settle()
    for (let i = 0; i < 50; i++) change(tree, `app/f${i}.ts`)
    await settle()
    expect(asked).toEqual(['app'])
    await release()
    await settle()
    expect(asked).toEqual(['app', 'app'])
  })

  it('reloads a collapsed folder that changed when it is opened again', async () => {
    const tree = await openTree(['app'])
    tree.toggleDir('app', ROOT)
    folders.app = [file('b.ts')]
    change(tree, 'app/b.ts')
    await settle()
    expect(asked).toEqual([])
    tree.toggleDir('app', ROOT)
    await settle()
    expect(asked).toEqual(['app'])
    expect(namesIn(tree, 'app')).toEqual(['b.ts'])
  })

  it('leaves an open folder under a collapsed one until it shows again', async () => {
    const tree = await openTree(['app', 'app/src'])
    tree.toggleDir('app', ROOT)
    change(tree, 'app/src/b.ts')
    await settle()
    expect(asked).toEqual([])
    tree.toggleDir('app', ROOT)
    await settle()
    expect(asked).toEqual(['app/src'])
  })

  it('reloads a collapsed root that changed when it is opened again', async () => {
    const tree = await openTree([])
    await tree.toggleRoot(ROOT)
    folders[''] = [file('new.md')]
    change(tree, 'new.md')
    await settle()
    expect(asked).toEqual([])
    await tree.toggleRoot(ROOT)
    expect(asked).toEqual([''])
    expect(tree.nodesOf(ROOT).map((n) => n.name)).toEqual(['new.md'])
  })

  it('does not retry a failed load until a change or a toggle', async () => {
    broken.add('app')
    const tree = await openTree([])
    tree.toggleDir('app', ROOT)
    tree.toggleDir('lib', ROOT)
    await settle()
    // Later tree updates must not retry the failed folder.
    change(tree, 'new.md')
    change(tree, 'lib/new.ts')
    await settle()
    expect(asked.filter((p) => p === 'app')).toHaveLength(1)

    asked.length = 0
    change(tree, 'app/b.ts')
    await settle()
    expect(asked).toEqual(['app'])

    asked.length = 0
    broken.clear()
    tree.toggleDir('app', ROOT)
    tree.toggleDir('app', ROOT)
    await settle()
    expect(asked).toEqual(['app'])
    expect(namesIn(tree, 'app')).toEqual(['src', 'a.ts'])
  })
})
