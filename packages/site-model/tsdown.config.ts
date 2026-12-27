import { defineConfig } from 'tsdown'
import base from '../../tsdown.config.ts'

// The command-line program is a second entry: `node dist/cli.js register ...`
export default defineConfig({ ...base, entry: ['src/index.ts', 'src/cli.ts'] })
