import { defineConfig } from 'tsdown'
import base from '../../tsdown.config.ts'

// Two entries: the library, and the report worker the server spawns for
// /api/system/context (dist/report-worker.js is the Worker entry).
export default defineConfig({ ...base, entry: ['src/index.ts', 'src/report-worker.ts'] })
