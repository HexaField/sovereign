// The text diff of a change, one patch per file, as a review shows it.

import { parseUnifiedDiff } from '@sovereign/graphcoder-core'

/** A file's patch longer than this is left out: nobody reads it, and the page would stall on it */
export const MAX_FILE_PATCH = 400_000

export interface ChangePatch {
  /** The merge base the change is measured from: a full commit sha */
  base: string
  /** The head commit: a full commit sha */
  head: string
  /** Each changed file's patch by its path (the old path of a deleted file); null for one too long to give */
  files: Record<string, string | null>
}

/** `git diff` output split at its `diff --git` lines, keyed by path */
export function splitPatch(text: string): ChangePatch['files'] {
  const files = new Map<string, string>()
  // Split after a line feed only: `^` with the m flag would also split inside a line holding U+2028
  for (const chunk of text.split(/(?<=\n)(?=diff --git )/)) {
    const file = parseUnifiedDiff(chunk)[0]
    // A file that changes type comes as two chunks, a deletion and an addition
    if (file) files.set(file.path, (files.get(file.path) ?? '') + chunk)
  }
  return Object.fromEntries([...files].map(([path, patch]) => [path, patch.length > MAX_FILE_PATCH ? null : patch]))
}
