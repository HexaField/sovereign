// What a change card's Review and Graph diff tabs read from the server. Each
// part loads once it is first needed and stays while the card is open, so
// switching tabs does not load again. Reads answer undefined until the first
// answer, and the last answer while a newer one loads (never Suspense).

import { createMemo, createResource, createSignal, type Accessor, type Resource } from 'solid-js'
import type { WorkNode } from '@sovereign/core/forge'
import type { ForgeApi } from '../api.js'
import type { ChangeMapResult, ChangeKey, GraphcoderApi, PatchResult, CachedStructure } from '../../graphcoder/api.js'
import type { CardTab } from './review-model.js'

export type BodyResult = { state: 'ready'; body: string } | { state: 'failed'; error: string }

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e))

const read = <T>(r: Resource<T>): T | undefined =>
  r.state === 'ready' || r.state === 'refreshing' ? r.latest : undefined

export interface ReviewData {
  body: Accessor<BodyResult | undefined>
  structure: Accessor<CachedStructure | undefined>
  /** Undefined too when there is no description to read a change map from */
  changeMap: Accessor<ChangeMapResult | undefined>
  patch: Accessor<PatchResult | undefined>
  /** Ask for the patch: the diff pane's first use */
  needPatch: () => void
}

export function createReviewData(opts: {
  node: Accessor<WorkNode>
  membrane: Accessor<string>
  tab: Accessor<CardTab>
  forge: ForgeApi
  graphcoder: Accessor<GraphcoderApi>
}): ReviewData {
  const reviewOpened = createMemo<boolean>((was) => was || opts.tab() === 'review' || opts.tab() === 'graph', false)
  const graphOpened = createMemo<boolean>((was) => was || opts.tab() === 'graph', false)
  const [patchNeeded, setPatchNeeded] = createSignal(false)

  /** Text keys: a graph poll that hands over an equal node loads nothing again */
  const change = createMemo(() => {
    const s = opts.node().structure
    return s?.state === 'ready' ? JSON.stringify([s.path, s.base, s.head]) : ''
  })
  const changeKey = (text: string): ChangeKey => {
    const [path, base, head] = JSON.parse(text) as [string, string, string]
    return { path, base, head }
  }

  const [body] = createResource(
    () => reviewOpened() && JSON.stringify([opts.membrane(), opts.node().id, opts.node().updatedAt]),
    async (key): Promise<BodyResult> => {
      const [membrane, id] = JSON.parse(key) as [string, string]
      try {
        return { state: 'ready', body: (await opts.forge.body(membrane, id)).body }
      } catch (e) {
        return { state: 'failed', error: message(e) }
      }
    }
  )
  const [structure] = createResource(
    // '' (no ready structure on the node) is not a key: a resource only skips its fetcher for false or null
    () => graphOpened() && (change() || false),
    async (key): Promise<CachedStructure> => {
      try {
        return await opts.graphcoder().cachedStructure(changeKey(key))
      } catch (e) {
        return { state: 'failed', error: message(e) }
      }
    }
  )
  const [changeMap] = createResource(
    () => {
      const text = read(body)
      if (!graphOpened() || !change() || text?.state !== 'ready' || !text.body.trim()) return false
      return JSON.stringify([change(), text.body])
    },
    async (key): Promise<ChangeMapResult> => {
      const [at, text] = JSON.parse(key) as [string, string]
      try {
        return await opts.graphcoder().changeMap(changeKey(at), text)
      } catch (e) {
        return { state: 'failed', error: message(e) }
      }
    }
  )
  // While a newer head computes or fails the source is false: the resource keeps the last patch on screen.
  const [patch] = createResource(
    () => patchNeeded() && (change() || false),
    async (key): Promise<PatchResult> => {
      try {
        return await opts.graphcoder().patch(changeKey(key))
      } catch (e) {
        return { state: 'failed', error: message(e) }
      }
    }
  )

  return {
    body: () => read(body),
    structure: () => read(structure),
    changeMap: () => read(changeMap),
    patch: () => read(patch),
    needPatch: () => void setPatchNeeded(true)
  }
}
