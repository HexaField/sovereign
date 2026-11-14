// Solid glue for views: watch a scope and hold the resources on screen for as long as the view shows them.

import { createEffect, createMemo, onCleanup } from 'solid-js'
import type { ScmResource, ScmStore } from './store.js'
import type { ScmScope, ScmStatus } from './types.js'

/** Watch `scope` while the calling component lives (follows the accessor); returns its status resource. */
export function useScmScope(store: ScmStore, scope: () => ScmScope | null): () => ScmResource<ScmStatus> | null {
  createEffect(() => {
    const s = scope()
    if (!s) return
    onCleanup(store.watch(s))
  })
  return createMemo(() => {
    const s = scope()
    return s ? store.status(s) : null
  })
}

/** The resource for the current key, held (refreshed on `scm.changed`) while it is the current one. */
export function useHeld<T>(store: ScmStore, get: () => ScmResource<T> | null): () => ScmResource<T> | null {
  const res = createMemo(get)
  createEffect(() => {
    const r = res()
    if (!r) return
    onCleanup(store.hold(r as ScmResource<unknown>))
  })
  return res
}
