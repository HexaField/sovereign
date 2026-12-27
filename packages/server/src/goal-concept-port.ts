// The real `ConceptImpactPort` of the goal-state job (plan goal-state-feed.md §4.3): the concept pages that a merged
// PR shifted. `@sovereign/work-graph` asks the port and never imports GraphCoder; this file joins the two.
//
// A merged PR maps to one range: the commit the merge made on the base branch (`mergeCommit`, which the Forge keeps
// in `Change.extra`) and its first parent, the base branch as it stood at the merge. That holds for a merge commit
// (first parent = the base, second = the PR head), for a squash commit (its one parent) and needs neither the PR
// head, which a squash merge may leave out of the checkout, nor the base branch as it is now. GraphCoder's own
// `structureOf` computes that range and caches it on disk by (checkout, merge base, head), so a PR is analysed once
// and a restart reads it back. The port adds no cache of its own on disk: it only remembers the page list of a PR
// that it already answered.
//
// The checkout only needs the merge commit. `git.fetch` of a full sha adds objects and nothing else: it moves no
// branch and adds no ref. A rebase merge puts N commits on the base branch; the range then holds the last one only.

import type { Change } from '@sovereign/core'
import type { GitPort } from '@sovereign/graphcoder-core'
import type { StructureOf } from '@sovereign/graphcoder-core/contract'
import type { ConceptImpactPort } from '@sovereign/work-graph'

const FULL_SHA = /^[0-9a-f]{40}$/

export interface ConceptImpactPortDeps {
  /** The Forge's cached change (`ForgeService.changeOf`): its state and `extra.mergeCommit`. */
  change(repo: string, number: number): Pick<Change, 'state' | 'extra'> | undefined
  /** The local checkouts of a repo, in the order to try them (the Forge's discovery of the repo's remotes). */
  checkouts(repo: string): string[]
  /** GraphCoder's git port: it fetches a commit by sha and resolves a ref. */
  git: Pick<GitPort, 'fetch' | 'resolve'>
  /** GraphCoder's `structureOf`: it holds the repo-to-checkout allow list and the on-disk structure cache. */
  structureOf: StructureOf
  log?: (msg: string) => void
}

/** The page ids of a structure whose page was added, changed or removed; `undefined` for a repo with no concept tree. */
function shiftedPages(structure: Awaited<ReturnType<StructureOf>>): string[] | undefined {
  if (!structure.concepts) return undefined
  // The root page has the id '': a goal cannot name it as a target, so it counts for nothing here.
  return [...new Set(structure.concepts.pages.filter((p) => p.page && p.id).map((p) => p.id))].sort()
}

export function createConceptImpactPort(deps: ConceptImpactPortDeps): ConceptImpactPort {
  const log = deps.log ?? (() => undefined)
  /** `repo#number@mergeCommit` → the answer. A PR that gave no data is not kept: the next call tries again. */
  const answered = new Map<string, Promise<string[] | undefined>>()

  async function compute(repo: string, number: number, merge: string): Promise<string[] | undefined> {
    for (const dir of deps.checkouts(repo)) {
      try {
        await deps.git.fetch(dir, [merge])
        const parent = await deps.git.resolve(dir, `${merge}^1`)
        if (!parent) continue
        return shiftedPages(await deps.structureOf(dir, parent, merge))
      } catch (err) {
        log(`concepts of ${repo}#${number} in ${dir}: ${(err as Error).message}`)
      }
    }
    return undefined
  }

  return {
    async changedPages({ repo, number }) {
      const change = deps.change(repo, number)
      const merge = change?.extra?.mergeCommit
      if (change?.state !== 'merged' || typeof merge !== 'string' || !FULL_SHA.test(merge)) return undefined
      const key = `${repo}#${number}@${merge}`
      let job = answered.get(key)
      if (!job) {
        job = compute(repo, number, merge)
        answered.set(key, job)
        void job.then((pages) => {
          if (pages === undefined && answered.get(key) === job) answered.delete(key)
        })
      }
      return job
    }
  }
}
