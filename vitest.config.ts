import { defineConfig } from 'vitest/config'
import { solidForTests } from './packages/client/vitest.solid.js'

export default defineConfig({
  // The client's render tests (`*.test.tsx`) need Solid's compiler; it touches only the files they render
  plugins: [solidForTests()],
  // Workspace packages resolve to their sources (the `development` export), not `dist`: `bin/sovereign build`
  // runs the config schema test before it builds, so a new export would not exist in `dist` yet
  ssr: { resolve: { conditions: ['development'] } },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'packages/client/src/**/*.test.tsx'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/tests/**']
  }
})
