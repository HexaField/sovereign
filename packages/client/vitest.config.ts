import { defineConfig, type UserConfig } from 'vite'
import { solidForTests } from './vitest.solid.js'

export default defineConfig({
  plugins: [solidForTests()],
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    environment: 'node'
  }
} as UserConfig)
