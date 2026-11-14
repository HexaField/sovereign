import { defineConfig } from 'vitest/config'
import { solidForTests } from './packages/client/vitest.solid.js'

export default defineConfig({
  // The client's render tests (`*.test.tsx`) need Solid's compiler; it touches only the files they render
  plugins: [solidForTests()],
  test: {
    include: ['packages/*/src/**/*.test.ts', 'packages/client/src/**/*.test.tsx'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/tests/**']
  }
})
