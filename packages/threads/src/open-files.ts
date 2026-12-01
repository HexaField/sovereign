// Open files — the files open in a thread's workspace. The thread owns the list,
// so every device on the thread shows the same one.

import * as path from 'node:path'
import type { OpenFiles } from '@sovereign/core'

/** Most open files a thread keeps. */
export const MAX_OPEN_FILES = 50

/**
 * Read an `openFiles` value from a request body or threads.json.
 *
 * `paths` must be absolute path strings and `active` must be null or one of
 * them; anything else is an error that says what is wrong. The value to store
 * holds each path once and at most MAX_OPEN_FILES of them: over that, the
 * earliest paths go first, and the active one always stays.
 */
export function parseOpenFiles(raw: unknown): { openFiles: OpenFiles } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'openFiles must be { paths, active } or null' }
  }
  const { paths, active } = raw as Record<string, unknown>
  if (!Array.isArray(paths) || !paths.every((p): p is string => typeof p === 'string' && path.isAbsolute(p))) {
    return { error: 'openFiles.paths must be an array of absolute paths' }
  }
  const unique = [...new Set(paths)]
  if (active !== null && (typeof active !== 'string' || !unique.includes(active))) {
    return { error: 'openFiles.active must be null or one of openFiles.paths' }
  }
  const over = Math.max(unique.length - MAX_OPEN_FILES, 0)
  const dropped = new Set(unique.filter((p) => p !== active).slice(0, over))
  return { openFiles: { paths: unique.filter((p) => !dropped.has(p)), active } }
}
