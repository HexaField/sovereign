// The file tree's state: the workspace roots, each root's loaded nodes, and which roots and folders are expanded.
// Call inside a component (it uses effects).
//
// - Loading follows the expanded set, not the click: the set is persisted and shared, each panel loads its own tree.
// - A refresh fetches the top level and every expanded folder together and swaps them in at once, so a file change
//   does not collapse the tree and rebuild it level by level.
// - Reveal expands the folders above a file and scrolls its row into view (as VS Code does).

import { createEffect, createMemo, createSignal, on, onMount, type Accessor } from 'solid-js'
import { persistedExpandedDirs, setPersistedExpandedDirs } from '../../store.js'
import { ancestorDirs, byDepth, findNode, rootFor, withChildren } from '../file-tree.js'
import { fetchRoots, fetchSubtree, fetchTree, type FileNode, type FileRoot } from './api.js'

const dirKey = (rootPath: string, dirPath: string) => `${rootPath}:${dirPath}`

export function createFileTreeState(activePath: Accessor<string | null>) {
  const [roots, setRoots] = createSignal<FileRoot[]>([])
  // Tree data keyed by root path
  const [treeMaps, setTreeMaps] = createSignal<Record<string, FileNode[]>>({})
  const [expandedDirs, setExpandedDirs] = createSignal<Set<string>>(new Set(persistedExpandedDirs()))
  // Which root sections show their tree
  const [expandedRoots, setExpandedRoots] = createSignal<Set<string>>(new Set())

  const expandedIn = (rootPath: string) =>
    [...expandedDirs()].filter((k) => k.startsWith(rootPath + ':')).map((k) => k.slice(rootPath.length + 1))

  /** Fetch the children of `dirs` and merge them in, parents first. */
  const loadingDirs = new Set<string>()
  const loadDirs = async (rootPath: string, dirs: string[]) => {
    const ordered = byDepth(dirs)
    ordered.forEach((d) => loadingDirs.add(dirKey(rootPath, d)))
    try {
      const fetched = await Promise.all(ordered.map((d) => fetchSubtree(rootPath, d)))
      setTreeMaps((prev) => {
        let nodes = prev[rootPath] ?? []
        ordered.forEach((d, i) => (nodes = withChildren(nodes, d, fetched[i])))
        return { ...prev, [rootPath]: nodes }
      })
    } finally {
      ordered.forEach((d) => loadingDirs.delete(dirKey(rootPath, d)))
    }
  }

  // Load the children of every expanded folder whose parent is loaded and whose own children are not.
  createEffect(() => {
    const maps = treeMaps()
    expandedDirs()
    for (const rootPath of expandedRoots()) {
      const nodes = maps[rootPath]
      if (!nodes) continue
      const missing = expandedIn(rootPath).filter((d) => {
        const n = findNode(nodes, d)
        return n?.type === 'directory' && !n.children && !loadingDirs.has(dirKey(rootPath, d))
      })
      if (missing.length) void loadDirs(rootPath, missing)
    }
  })

  // One load per root at a time, so a reveal waits for a load already under way.
  const rootLoads = new Map<string, Promise<void>>()
  /** Reload a root with its expanded folders, swapped in at once. */
  const reloadRoot = (rootPath: string) => {
    const dirs = byDepth(expandedIn(rootPath))
    const p = Promise.all([fetchTree(rootPath), ...dirs.map((d) => fetchSubtree(rootPath, d))])
      .then(([top, ...subs]) => {
        let nodes = top
        dirs.forEach((d, i) => (nodes = withChildren(nodes, d, subs[i])))
        setTreeMaps((prev) => ({ ...prev, [rootPath]: nodes }))
      })
      .then(
        () => undefined,
        () => void rootLoads.delete(rootPath)
      )
    rootLoads.set(rootPath, p)
    return p
  }

  const expandRoot = async (rootPath: string) => {
    if (!expandedRoots().has(rootPath)) setExpandedRoots((s) => new Set(s).add(rootPath))
    await (rootLoads.get(rootPath) ?? reloadRoot(rootPath))
  }

  /** Expand a root (loading its tree the first time) or collapse it. */
  const toggleRoot = async (rootPath: string) => {
    if (!expandedRoots().has(rootPath)) return expandRoot(rootPath)
    setExpandedRoots((prev) => {
      const s = new Set(prev)
      s.delete(rootPath)
      return s
    })
  }

  const setExpanded = (s: Set<string>) => {
    setExpandedDirs(s)
    setPersistedExpandedDirs([...s])
  }

  /** Expand or collapse a folder; its children load through the effect above. */
  const toggleDir = (dirPath: string, rootPath: string) => {
    const key = dirKey(rootPath, dirPath)
    const s = new Set(expandedDirs())
    if (s.has(key)) {
      s.delete(key)
      setExpanded(s)
      return
    }
    setExpanded(s.add(key))
  }

  const isExpanded = (rootPath: string, dirPath: string) => expandedDirs().has(dirKey(rootPath, dirPath))

  // ── Reveal ──
  let treeEls: HTMLElement[] = []
  /** Register a scrolling tree container; returns its unregister. */
  const addTreeEl = (el: HTMLElement) => {
    treeEls.push(el)
    return () => void (treeEls = treeEls.filter((t) => t !== el))
  }
  const scrollToActive = () => {
    const path = activePath()
    if (!path) return
    requestAnimationFrame(() => {
      for (const box of treeEls) {
        const row = box.querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(path)}"]`)
        if (!row) continue
        const r = row.getBoundingClientRect()
        const b = box.getBoundingClientRect()
        if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - (b.height - r.height) / 2
      }
    })
  }

  const revealFile = async (filePath: string) => {
    const rootPath = rootFor(roots(), filePath)
    if (!rootPath) return
    await expandRoot(rootPath)
    const dirs = ancestorDirs(filePath.slice(rootPath.length + 1))
    const keys = dirs.map((d) => dirKey(rootPath, d))
    // Fetch every unloaded ancestor in one round trip, rather than a level at a time.
    const nodes = treeMaps()[rootPath] ?? []
    const unloaded = dirs.filter((d) => !findNode(nodes, d)?.children && !loadingDirs.has(dirKey(rootPath, d)))
    if (unloaded.length) void loadDirs(rootPath, unloaded)
    if (keys.some((k) => !expandedDirs().has(k))) setExpanded(new Set([...expandedDirs(), ...keys]))
  }

  // Scroll once the open file's row exists — its folders load one level at a time.
  const activeRowLoaded = createMemo(() => {
    const path = activePath()
    const rootPath = path ? rootFor(roots(), path) : undefined
    return !!rootPath && !!findNode(treeMaps()[rootPath] ?? [], path!.slice(rootPath.length + 1))
  })
  createEffect(
    on([activePath, activeRowLoaded], ([, loaded]) => {
      if (loaded) scrollToActive()
    })
  )

  // Follow the open file in the tree.
  createEffect(
    on([activePath, roots], ([path]) => {
      if (path) void revealFile(path)
    })
  )

  // Sync the expanded set from the store (other panel instances, a thread switch).
  createEffect(() => {
    setExpandedDirs(new Set(persistedExpandedDirs()))
  })

  onMount(async () => {
    const r = await fetchRoots()
    setRoots(r)
    // Auto-expand the first root
    if (r.length > 0) void toggleRoot(r[0].path)
  })

  return {
    roots,
    nodesOf: (rootPath: string) => treeMaps()[rootPath] ?? [],
    isRootExpanded: (rootPath: string) => expandedRoots().has(rootPath),
    isExpanded,
    toggleRoot,
    toggleDir,
    /** Reloads the expanded folders too, or they would show empty after a file change. */
    refreshRoot: reloadRoot,
    addTreeEl,
    scrollToActive
  }
}

export type FileTreeState = ReturnType<typeof createFileTreeState>
