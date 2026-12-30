// Solid's compiler for the client's render tests (`*.test.tsx`), shared by the client's and the root vitest config.

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin, UserConfig } from 'vite'
import solid from 'vite-plugin-solid'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))

/**
 * The components the render tests reach: only these compile with Solid's compiler under vitest. A test in the `node`
 * environment gets the SSR output (render to a string); a test in `jsdom` gets the DOM output and a live DOM.
 */
export const SOLID_RENDER_TEST_FILES = [
  here('./src/features/review/GitGraph.tsx'),
  here('./src/features/review/HorizonSelect.tsx'),
  here('./src/features/review/PrList.tsx'),
  here('./src/features/review/AddItem.tsx'),
  here('./src/features/review/PhoneHeader.tsx'),
  here('./src/features/review/ReviewHeader.tsx'),
  here('./src/features/review/ReviewHeader.render.test.tsx'),
  here('./src/features/workspace/ViewPicker.tsx'),
  here('./src/features/workspace/panels/files/FileToolbar.tsx'),
  here('./src/features/workspace/panels/files/FileToolbar.render.test.tsx'),
  here('./src/features/review/review-render.test.tsx'),
  here('./src/features/workspace/panels/files/FileViewer.tsx'),
  here('./src/features/workspace/panels/files/FileViewer.render.test.tsx'),
  here('./src/features/workspace/panels/files/FileTabs.tsx'),
  here('./src/features/workspace/panels/files/FileTabs.render.test.tsx'),
  here('./src/features/workspace/panels/files/FileTree.tsx'),
  here('./src/features/workspace/panels/files/FileTree.render.test.tsx'),
  here('./src/features/workspace/panels/files/TreeContextMenu.tsx'),
  here('./src/features/workspace/panels/files/copy-path.tsx'),
  here('./src/features/chat/VoiceDraftBubble.tsx'),
  here('./src/features/chat/VoiceDraftBubble.test.tsx'),
  here('./src/features/forge/WorkCard.tsx'),
  here('./src/features/forge/work-card.test.tsx'),
  here('./src/features/chat/RoutePicker.tsx'),
  here('./src/features/chat/RoutePicker.test.tsx'),
  here('./src/features/forge/DecisionsView.tsx'),
  here('./src/features/forge/ActionsView.tsx'),
  here('./src/features/forge/actions-view.test.tsx'),
  here('./src/features/voice/DictateField.tsx'),
  here('./src/features/forge/MobileSheet.tsx'),
  here('./src/features/forge/decisions-focus.test.tsx'),
  here('./src/features/forge/NodeCardBox.tsx'),
  here('./src/features/forge/NodeCard.tsx'),
  here('./src/features/forge/CardPlan.tsx'),
  here('./src/features/forge/MilestoneField.tsx'),
  here('./src/features/forge/StreamCard.tsx'),
  here('./src/features/forge/OutlineView.tsx'),
  here('./src/features/forge/AxisTabs.tsx'),
  here('./src/features/forge/ConceptOutline.tsx'),
  here('./src/features/forge/plan-section.test.tsx'),
  here('./src/features/forge/outline-view.test.tsx'),
  here('./src/features/forge/EpicStatusSelect.tsx'),
  here('./src/features/forge/card-tabs.test.tsx'),
  here('./src/features/forge/KanbanBoard.tsx'),
  here('./src/features/forge/StatusTip.tsx'),
  here('./src/features/forge/kanban-board.test.tsx'),
  here('./src/features/forge/review/') + '**/*.tsx',
  here('./src/features/goals/') + '**/*.tsx',
  here('./src/features/timeline/TimelinePanel.tsx'),
  here('./src/features/graphcoder/') + '**/*.tsx',
  here('./src/features/diff/DiffLines.tsx'),
  here('./src/features/diff/thread-git-context.test.tsx'),
  here('./src/features/diff/ViewModeToggle.tsx'),
  here('./src/features/dashboard/ThreadList.tsx'),
  here('./src/features/dashboard/ThreadList.render.test.tsx'),
  here('./src/features/threads/ThreadActions.tsx'),
  here('./src/features/threads/ThreadStatus.tsx'),
  here('./src/features/threads/ModelLock.tsx'),
  here('./src/features/threads/ModelLock.test.tsx'),
  here('./src/features/chat/MessageBubble.tsx'),
  here('./src/features/chat/MessageBubble.render.test.tsx'),
  here('./src/ui/icons.tsx'),
  here('./src/ui/Dialog.tsx')
]

/** solid-js's browser builds, by import specifier: the jsdom environment runs components on these. */
const solidRoot = dirname(createRequire(import.meta.url).resolve('solid-js/package.json'))
const SOLID_BROWSER_BUILDS: Record<string, string> = {
  'solid-js': join(solidRoot, 'dist/solid.js'),
  'solid-js/web': join(solidRoot, 'web/dist/web.js'),
  'solid-js/store': join(solidRoot, 'store/dist/store.js')
}

/**
 * Solid's compiler, so `*.test.tsx` can render components. `dev: false` keeps the resolve conditions as they were (no
 * `development`), so workspace packages still resolve to their `dist`; `hot: false` leaves out solid-refresh, which
 * needs that dev build.
 *
 * In the `node` environment solid-js resolves to its server build: memos and signals work, effects do not run, and
 * components render to a string. In `jsdom` (`// @vitest-environment jsdom`, vitest's `client` environment) vitest
 * resolves with Node's conditions too, so the wrapper points solid-js at its browser build there: effects run and
 * `render` mounts into the jsdom document. solid-js is inlined (not loaded by Node) so its own imports of `solid-js`
 * go through that resolver as well, and the whole graph shares one Solid runtime.
 *
 * Only `SOLID_RENDER_TEST_FILES` go through the compiler: Solid's SSR output throws on client-only calls at module load
 * (event delegation, xterm), which breaks `.test.ts` files that import other components for their helpers. Every other
 * `.tsx` keeps esbuild's transform, as before.
 *
 * In test mode the plugin also adds `@testing-library/jest-dom/vitest` to `setupFiles` when it can resolve it from its
 * own directory; the client does not depend on jest-dom, so vitest then fails to load it. The wrapper drops that entry,
 * and replaces the plugin's `server.deps.external: [/solid-js/]` with the inline above.
 */
export function solidForTests(): Plugin {
  const plugin = solid({ ssr: true, dev: false, hot: false, include: SOLID_RENDER_TEST_FILES })
  const config = plugin.config as (this: unknown, c: UserConfig, env: unknown) => Promise<UserConfig | null | void>
  const resolveId = plugin.resolveId as (id: string) => string | undefined
  return {
    ...plugin,
    async config(userConfig, env) {
      const out = await config.call(this, userConfig, env)
      const test = (out as { test?: { setupFiles?: unknown; server?: unknown } } | null | undefined)?.test
      if (test) {
        delete test.setupFiles
        test.server = { deps: { inline: [/solid-js/] } }
      }
      return out
    },
    resolveId(id) {
      if (this.environment?.name === 'client' && SOLID_BROWSER_BUILDS[id]) return SOLID_BROWSER_BUILDS[id]
      return resolveId(id)
    }
  }
}
