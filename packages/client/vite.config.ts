import tailwindcss from '@tailwindcss/vite'
import fs from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'vite'
import solid from 'vite-plugin-solid'

// Dev defaults — change here if you need to point the dev client at a remote
// Sovereign. Sovereign config (host/port/tls) lives in {dataDir}/config.json;
// the client is fronted by the server in production, so these values only
// matter when running `pnpm --filter @sovereign/client dev`.
const DEV_HOST = 'localhost'
const DEV_PORT = 3000
// SOVEREIGN_E2E_API overrides the proxy target during e2e tests so the
// Vite dev server routes API calls to the isolated test server (port 5899),
// never to production (port 5801). Set by playwright.config.ts webServer.env.
const API_TARGET = process.env.SOVEREIGN_E2E_API || 'https://localhost:5801'

export default defineConfig({
  plugins: [solid(), tailwindcss()],
  server: {
    host: DEV_HOST,
    port: DEV_PORT,
    https: {
      key: fs.readFileSync(path.resolve(process.cwd(), '../../.certs/localhost.key')),
      cert: fs.readFileSync(path.resolve(process.cwd(), '../../.certs/localhost.cert'))
    },
    proxy: {
      // xfwd: X-Forwarded-Host keeps the browser's host, so the server's
      // request guard (server/src/request-guard.ts) sees the dev origin as its own.
      '/ws': { target: API_TARGET, ws: true, secure: false, xfwd: true },
      '/api': { target: API_TARGET, secure: false, changeOrigin: true, xfwd: true },
      '/health': { target: API_TARGET, secure: false, changeOrigin: true, xfwd: true }
    }
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    setupFiles: []
  }
})
