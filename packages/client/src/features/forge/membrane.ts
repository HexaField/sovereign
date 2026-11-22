// Which membrane (or all of them) the Forge tab shows — pure.

export interface MembraneMeta {
  id: string
  name: string
  workspaceIds: string[]
  color?: string
}

/**
 * The active membrane: the one the user picked in the tab (if it still
 * exists), else the active thread's membrane, else the first membrane that
 * holds the active workspace, else the first membrane with any workspace.
 */
export function pickMembrane(
  membranes: MembraneMeta[],
  ctx: { chosen?: string | null; threadMembrane?: string | null; workspaceId?: string | null }
): string | null {
  const has = (id: string | null | undefined): id is string => !!id && membranes.some((m) => m.id === id)
  if (has(ctx.chosen)) return ctx.chosen
  if (has(ctx.threadMembrane)) return ctx.threadMembrane
  if (ctx.workspaceId && ctx.workspaceId !== '_global') {
    const m = membranes.find((x) => x.workspaceIds.includes(ctx.workspaceId!))
    if (m) return m.id
  }
  return (membranes.find((m) => m.workspaceIds.length > 0) ?? membranes[0])?.id ?? null
}

/** The switcher's value for "All membranes" (also what localStorage keeps). */
export const ALL_MEMBRANES = '*'

/**
 * What the Forge shows: one membrane, every membrane (the Decisions mode
 * only; the graph and Kanban ask for one), or nothing while the list loads.
 */
export type MembraneScope = { kind: 'one'; membrane: string } | { kind: 'all'; membranes: string[] } | { kind: 'none' }

/** All when chosen (and there are membranes), else `pickMembrane`'s one. */
export function pickScope(
  membranes: MembraneMeta[],
  ctx: { chosen?: string | null; threadMembrane?: string | null; workspaceId?: string | null }
): MembraneScope {
  if (!membranes.length) return { kind: 'none' }
  if (ctx.chosen === ALL_MEMBRANES) return { kind: 'all', membranes: membranes.map((m) => m.id) }
  const one = pickMembrane(membranes, ctx)
  return one ? { kind: 'one', membrane: one } : { kind: 'none' }
}

/** The switcher's value: a membrane id, ALL_MEMBRANES, or '' with nothing to show. */
export const scopeValue = (s: MembraneScope): string =>
  s.kind === 'one' ? s.membrane : s.kind === 'all' ? ALL_MEMBRANES : ''

/** The membranes whose data the scope shows. */
export const scopeMembranes = (s: MembraneScope): string[] =>
  s.kind === 'one' ? [s.membrane] : s.kind === 'all' ? s.membranes : []

/** Changes whenever the shown data must reload (All over a changed list included). */
export const scopeKey = (s: MembraneScope): string =>
  s.kind === 'all' ? `${ALL_MEMBRANES}:${s.membranes.join(',')}` : scopeValue(s)

export interface MembraneOption {
  value: string
  label: string
  selected: boolean
}

/**
 * The switcher's options, each marked `selected` for the scope shown. A
 * select's `value` set before its options exist falls back to the first
 * option, so the selection rides on the options themselves. "All membranes"
 * comes first when there is more than one membrane.
 */
export function membraneOptions(membranes: MembraneMeta[], scope: MembraneScope): MembraneOption[] {
  const value = scopeValue(scope)
  const all = membranes.length > 1 ? [{ value: ALL_MEMBRANES, label: 'All membranes' }] : []
  return [...all, ...membranes.map((m) => ({ value: m.id, label: m.name }))].map((o) => ({
    ...o,
    selected: o.value === value
  }))
}

/**
 * A load that finishes under a stream of calls. One run at a time; every call made during
 * a run shares one more run after it, and resolves when that run ends, so a caller always
 * gets data read after its call. `forge.updated` can come every few tens of milliseconds
 * while agents edit plans; a "latest call wins" guard dropped every load that a newer
 * one overtook, so a list stayed stale until the events paused.
 */
export function coalesce(fn: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null
  let queued: Promise<void> | null = null
  const load = (): Promise<void> => {
    if (!running) {
      running = fn().finally(() => {
        running = null
      })
      return running
    }
    // A failed run still lets the queued one go.
    const next = (): Promise<void> => {
      queued = null
      return load()
    }
    queued ??= running.then(next, next)
    return queued
  }
  return load
}

/** Threads for the assign picker: the membrane's own first, then by recent activity. */
export function threadChoices<
  T extends { id: string; label: string; membraneId?: string; lastActivity?: number; archived?: boolean }
>(threads: T[], membrane: string): T[] {
  return threads
    .filter((t) => !t.archived)
    .sort(
      (a, b) =>
        Number(b.membraneId === membrane) - Number(a.membraneId === membrane) ||
        (b.lastActivity ?? 0) - (a.lastActivity ?? 0) ||
        (a.id < b.id ? -1 : 1)
    )
}
