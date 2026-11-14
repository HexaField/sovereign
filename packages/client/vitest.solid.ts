// Solid's compiler for the client's render tests (`*.test.tsx`), shared by the client's and the root vitest config.

import { fileURLToPath } from 'node:url'
import type { Plugin, UserConfig } from 'vite'
import solid from 'vite-plugin-solid'

/** The components the render tests reach: only these compile with Solid's SSR transform under vitest. */
export const SOLID_RENDER_TEST_FILES = [
  fileURLToPath(new URL('./src/features/workspace/panels/git/', import.meta.url)) + '**/*.tsx'
]

/**
 * Solid's compiler with its SSR output, so `*.test.tsx` can render components to a string in Node (solid-js resolves
 * to its server build under vitest: memos and signals work, effects do not run). `dev: false` keeps the resolve
 * conditions as they were (no `development`), so workspace packages still resolve to their `dist`.
 *
 * Only `SOLID_RENDER_TEST_FILES` go through it: Solid's SSR output throws on client-only calls at module load (event
 * delegation, xterm), which breaks `.test.ts` files that import other components for their helpers. Every other
 * `.tsx` keeps esbuild's transform, as before.
 *
 * In test mode the plugin also adds `@testing-library/jest-dom/vitest` to `setupFiles` when it can resolve it from its
 * own directory; the client does not depend on jest-dom, so vitest then fails to load it. The wrapper drops that entry.
 */
export function solidForTests(): Plugin {
  const plugin = solid({ ssr: true, dev: false, include: SOLID_RENDER_TEST_FILES })
  const config = plugin.config as (this: unknown, c: UserConfig, env: unknown) => Promise<UserConfig | null | void>
  return {
    ...plugin,
    async config(userConfig, env) {
      const out = await config.call(this, userConfig, env)
      const test = (out as { test?: { setupFiles?: unknown } } | null | undefined)?.test
      if (test) delete test.setupFiles
      return out
    }
  }
}
