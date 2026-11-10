// Public surface of the Claude Code adapter.

export { createClaudeCodeBackend, type ClaudeCodeBackend, type ClaudeCodeBackendDeps } from './claude-code.js'
export { claudeCodeConfigGetter } from './config.js'
export {
  createSovereignMcpServer,
  createForgeMcpServer,
  SUBAGENT_SOVEREIGN_TOOLS,
  type SovereignToolDeps,
  type EmbeddingsToolDeps,
  type TaskMcpDeps,
  type PrWatchMcpDeps
} from './mcp-server.js'
export { forgeTools, type ForgeMcpDeps } from './forge-tools.js'
export { decisionTools, DECISION_TOOLS, type DecisionMcpDeps, type DecisionOpenInput } from './decision-tools.js'
export { ensureLayeredContextFile, ensureAd4mSkill } from './personality.js'
export { createPersonalityCompiler } from './personality-compiler.js'
export type { PersonalityCompiler, PersonalityCompilerOptions, PersonalityManifest } from './personality-compiler.js'
export {
  parseClaudeCodeTurns,
  readAllClaudeCodeMessages,
  readRecentClaudeCodeMessages,
  normalizeClaudeCodeEntry,
  computeUsageFromFile,
  usageSinceFromFile
} from './history.js'
export { encodeCwdToProjectDir, defaultAgentDir, sessionJsonlPath, projectsDirForCwd } from './path-encoding.js'
export type { ClaudeCodeConfig, ClaudeSessionState } from './types.js'
export { createAskUserQuestionStore } from './ask-user-question-store.js'
export type { AskUserQuestionStore } from './ask-user-question-store.js'
export { parseCozempicOutput, parseSizeToChars, type ParsedCozempicMetric } from './cozempic-parser.js'
