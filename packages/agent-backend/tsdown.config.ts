import { defineConfig } from 'tsdown'
import base from '../../tsdown.config.ts'

// Two entries: the library, and the model catalog published as the
// `@sovereign/agent-backend/claude-code/model-catalog` subpath for consumers
// (the context-metrics report worker) that only need the model → context
// window mapping, without this index's import graph.
export default defineConfig({ ...base, entry: ['src/index.ts', 'src/claude-code/model-catalog.ts'] })
