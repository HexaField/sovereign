// The file tree's state: the workspace roots, each root's loaded nodes, and which roots and folders are expanded.
// Call inside a component (it uses effects).
//
// - Loading follows the expanded set, not the click: the set is persisted and shared, each panel loads its own tree.
// - A file change refetches only the folder that lists it, and only if that folder is shown; a hidden one is
//   forgotten and loads again when shown. Refetches are collected and run one at a time (agents change files all
//   the time, and a request per change exhausts the browser).
// - A manual refresh fetches the top level and every expanded folder together and swaps them in at once, so it does
//   not collapse the tree and rebuild it level by level.
// - Reveal expands the folders above a file and scrolls its row into view (as VS Code does).

import { createEffect, createMemo, createSignal, on, onCleanup, onMount, type Accessor } from 'solid-js'
import { persistedExpandedDirs, setPersistedExpandedDirs } from '../../store.js'
import { ancestorDirs, byDepth, findNode, keepLoaded, rootFor, withChildren } from '../file-tree.js'
import { fetchRoots, fetchSubtree, fetchTree, type FileNode, type FileRoot } from './api.js'

const dirKey = (rootPath: string, dirPath: string) => `${rootPath}:${dirPath}`

/** How long changes collect before their folders are refetched. */
const REFRESH_MS = 300

export function createFileTreeState(activePath: Accessor<string | null>) {
  const [roots, setRoots] = createSignal<FileRoot[]>([])
  // Tree data keyed by root path
  const [treeMaps, setTreeMaps] = createSignal<Record<string, FileNode[]>>({})
  const [expandedDirs, setExpandedDirs] = createSignal<Set<string>>(new Set(persistedExpandedDirs()))
  // Which root sections show their tree
  const [expandedRoots, setExpandedRoots] = createSignal<Set<string>>(new Set())

  const expandedIn = (rootPath: string) =>
    [...expandedDirs()].filter((k) => k.startsWith(rootPath + ':')).map((k) => k.slice(rootPath.length + 1))

  /** True when `dir` ('' = the top level) and every folder above it are open. */
  const isShown = (rootPath: string, dir: string) =>
    !dir || ancestorDirs(`${dir}/`).every((d) => expandedDirs().has(dirKey(rootPath, d)))

  /** Fetch the children of `dirs` and merge them in, parents first. */
  const loadingDirs = new Set<string>()
  // Folders whose load failed. Only a change in one or a toggle tries again, or each tree update would.
  const failedDirs = new Set<string>()
  const loadDirs = async (rootPath: string, dirs: string[]) => {
    const ordered = byDepth(dirs)
    ordered.forEach((d) => loadingDirs.add(dirKey(rootPath, d)))
    try {
      const fetched = await Promise.allSettled(ordered.map((d) => fetchSubtree(rootPath, d)))
      setTreeMaps((prev) => {
        let nodes = prev[rootPath] ?? []
        ordered.forEach((d, i) => {
          const result = fetched[i]
          if (result.status === 'rejected') return void failedDirs.add(dirKey(rootPath, d))
          failedDirs.delete(dirKey(rootPath, d))
          nodes = withChildren(nodes, d, result.value)
        })
        return { ...prev, [rootPath]: nodes }
      })
    } finally {
      ordered.forEach((d) => loadingDirs.delete(dirKey(rootPath, d)))
    }
  }

  // Load the children of every shown folder whose parent is loaded and whose own children are not.
  createEffect(() => {
    const maps = treeMaps()
    expandedDirs()
    for (const rootPath of expandedRoots()) {
      const nodes = maps[rootPath]
      if (!nodes) continue
      const missing = expandedIn(rootPath).filter((d) => {
        const key = dirKey(rootPath, d)
        const n = findNode(nodes, d)
        return (
          n?.type === 'directory' &&
          !n.children &&
          !loadingDirs.has(key) &&
          !failedDirs.has(key) &&
          isShown(rootPath, d)
        )
      })
      if (missing.length) void loadDirs(rootPath, missing)
    }
  })

  // One load per root at a time, so a reveal waits for a load already under way.
  const rootLoads = new Map<string, Promise<void>>()
  const reloading = new Set<string>()
  /** Reload a root with its expanded folders, swapped in at once. */
  const reloadRoot = (rootPath: string) => {
    const dirs = byDepth(expandedIn(rootPath))
    reloading.add(rootPath)
    const p = Promise.all([fetchTree(rootPath), ...dirs.map((d) => fetchSubtree(rootPath, d))])
      .then(([top, ...subs]) => {
        let nodes = top
        dirs.forEach((d, i) => {
          failedDirs.delete(dirKey(rootPath, d))
          nodes = withChildren(nodes, d, subs[i])
        })
        setTreeMaps((prev) => ({ ...prev, [rootPath]: nodes }))
      })
      .then(
        () => undefined,
        () => void rootLoads.delete(rootPath)
      )
      .finally(() => reloading.delete(rootPath))
    rootLoads.set(rootPath, p)
    return p
  }

  // ── File changes ──
  // Folders waiting for a refetch, one entry each ('' = the top level).
  const stale = new Map<string, { rootPath: string; dir: string }>()
  let draining = false
  let disposed = false
  onCleanup(() => (disposed = true))

  /** The listing of `dir` changed: queue a shown folder, forget a hidden one so that showing it loads it. */
  const folderChanged = (rootPath: string, dir: string) => {
    const key = dirKey(rootPath, dir)
    const nodes = treeMaps()[rootPath]
    const loaded = !!(dir ? findNode(nodes ?? [], dir)?.children : nodes)
    // A folder never loaded has nothing out of date, unless a load under way may have read it before the change.
    if (!loaded && !loadingDirs.has(key) && !failedDirs.has(key) && !reloading.has(rootPath)) return
    if (expandedRoots().has(rootPath) && isShown(rootPath, dir)) {
      stale.set(key, { rootPath, dir })
      if (!draining) void drain()
      return
    }
    stale.delete(key)
    failedDirs.delete(key)
    if (!expandedRoots().has(rootPath)) rootLoads.delete(rootPath)
    else if (loaded) setTreeMaps((prev) => ({ ...prev, [rootPath]: withChildren(prev[rootPath], dir, undefined) }))
  }

  const refetch = async (rootPath: string, dir: string) => {
    // Hidden since the change.
    if (!expandedRoots().has(rootPath) || !isShown(rootPath, dir)) return folderChanged(rootPath, dir)
    // Gone with its parent.
    if (dir && findNode(treeMaps()[rootPath] ?? [], dir)?.type !== 'directory') return
    try {
      const listing = await (dir ? fetchSubtree(rootPath, dir) : fetchTree(rootPath))
      failedDirs.delete(dirKey(rootPath, dir))
      setTreeMaps((prev) => {
        const nodes = prev[rootPath] ?? []
        return { ...prev, [rootPath]: dir ? withChildren(nodes, dir, listing) : keepLoaded(nodes, listing) }
      })
    } catch {
      /* keeps what it shows until the next change */
    }
  }

  /** One request at a time; a change during a folder's fetch queues it once more. */
  const drain = async () => {
    draining = true
    while (stale.size && !disposed) {
      await new Promise((resolve) => setTimeout(resolve, REFRESH_MS))
      // Parents first (a parent's path is the shorter).
      for (const [key, { rootPath, dir }] of [...stale].sort(([, a], [, b]) => a.dir.length - b.dir.length)) {
        // A load under way goes first; the folder stays queued.
        if (disposed || reloading.has(rootPath) || loadingDirs.has(key)) continue
        stale.delete(key)
        await refetch(rootPath, dir)
      }
    }
    draining = false
  }

  /** A file or folder was created, changed or deleted. */
  const fileChanged = (fullPath: string) => {
    // Every root that holds it: roots can nest.
    for (const { path } of roots()) {
      if (!fullPath.startsWith(path + '/')) continue
      folderChanged(
        path,
        fullPath
          .slice(path.length + 1)
          .split('/')
          .slice(0, -1)
          .join('/')
      )
    }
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
    failedDirs.delete(key)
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

  /** Show the contents of `dir` ('' = the top level): its root and every folder down to it open. */
  const expandTo = (rootPath: string, dir: string) => {
    void expandRoot(rootPath)
    if (!dir) return
    const keys = ancestorDirs(`${dir}/`).map((d) => dirKey(rootPath, d))
    keys.forEach((k) => failedDirs.delete(k))
    if (keys.some((k) => !expandedDirs().has(k))) setExpanded(new Set([...expandedDirs(), ...keys]))
  }

  /** The names a folder lists, as far as it has loaded. */
  const namesIn = (rootPath: string, dir: string): string[] => {
    const nodes = treeMaps()[rootPath] ?? []
    return ((dir ? findNode(nodes, dir)?.children : nodes) ?? []).map((n) => n.name)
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
    expandTo,
    namesIn,
    /** Manual refresh. Reloads the expanded folders too, or they would show empty. */
    refreshRoot: reloadRoot,
    fileChanged,
    addTreeEl,
    scrollToActive
  }
}

export type FileTreeState = ReturnType<typeof createFileTreeState>
