// Public surface of the agent-backend layer. Nothing outside this package
// should import from `./pi/*` or `./claude-code/*` directly — those are
// implementation details, with one deliberate exception: the
// `./claude-code/model-catalog` subpath export shares the model → context
// window mapping with @sovereign/context-metrics (its report worker can't
// afford to load this index).

export { createBackend } from './factory.js'
export { createModelLock, localModelRef, routeModelRef, type LocalModelConfig } from './model-lock.js'
export type { RoutingBackend, MultiBackendConfig, BackendInstance } from './factory.js'
export { routingAsBackend } from './routing-as-backend.js'
export { serverOrigin } from './server-origin.js'
export { wireAgentBackend } from './wiring.js'
export type { AgentBackendWiringInput, AgentBackendWiringResult } from './wiring.js'
export { buildSovereignMcpDeps } from './mcp-deps.js'
export type { SovereignMcpDepsInput } from './mcp-deps.js'
export { createSessionsRegistry } from '@sovereign/primitives'
export type { SessionsRegistry, ThreadSessionRecord } from '@sovereign/primitives'
export { createActiveSessions } from './active-sessions.js'
export type {
  ActiveSessions,
  ActiveSessionEntry,
  ActiveAgentStatus,
  ActiveSubagent,
  CreateActiveSessionsOptions
} from './active-sessions.js'
export { resumeActiveSessions } from './resume.js'
export type { ResumeOrchestratorOptions, ResumeOutcome, ResumeReport } from './resume.js'

// Re-export the canonical interface types from core so consumers only need a
// single import.
export type {
  AgentBackend,
  AgentBackendKind,
  AgentBackendEvents,
  BackendConnectionStatus,
  CreateSessionOptions,
  ContextBudget,
  DeviceInfo,
  SessionKind,
  SessionMeta,
  SessionSummary,
  SpawnSubagentOptions,
  SubagentSummary
} from '@sovereign/core'

// Claude Code adapter
export {
  createClaudeCodeBackend,
  claudeCodeConfigGetter,
  createPersonalityCompiler,
  createAskUserQuestionStore,
  type ClaudeCodeBackend,
  usageSinceFromFile,
  type PersonalityCompiler,
  type PersonalityCompilerOptions,
  type PersonalityManifest,
  type AskUserQuestionStore
} from './claude-code/index.js'

// Harness-neutral Sovereign tools (one definition for every harness)
export {
  createSovereignMcpServer,
  type SovereignToolDeps,
  type TaskMcpDeps,
  type PrWatchMcpDeps,
  type ForgeMcpDeps,
  type DecisionMcpDeps,
  type DecisionOpenInput,
  type ActionMcpDeps,
  type ActionOpenInput,
  type ActionUpdateInput,
  type GoalMcpDeps
} from './mcp/index.js'

// Local image generation (image_generate): the queue the server binds to the tool.
export { createImageQueue, type ImageGenToolDeps, type ImageSubmitResult } from './image-gen/image-gen.js'

// ACP harness thread backend (devin and future ACP adapters) + the shared
// harness spawn machinery the server wires the threads routes' cwd check to.
export { createAcpThreadBackend } from './harness/thread.js'
export type { AcpThreadBackendOptions } from './harness/thread.js'
export { createHarnessSlots, harnessCwdError, HARNESS_ADAPTERS } from './harness/spawn.js'
export type { HarnessSlots } from './harness/spawn.js'
// Agent routes: the catalogue, the availability context and route → profile.
export {
  createAgentRoutes,
  buildRouteContext,
  harnessRouteCapabilities,
  loginsPresent,
  parseAgentRoute,
  routeCatalogue,
  routeFromProfile,
  routeRun
} from './harness/route.js'
export type { AgentRoutes, AgentRoutesDeps, RouteContextInput, RouteRun, RouteThread } from './harness/route.js'

// Local LLM adapter
export {
  createLocalLlmBackend,
  localLlmConfigFromStore,
  localLlmConfigGetter,
  createInferenceClient
} from './local-llm/index.js'
export type { LocalLlmBackend, LocalLlmConfig, InferenceClient, InferenceClientConfig } from './local-llm/index.js'

// Metrics
export { createMetricsAccumulator } from './metrics.js'
export type {
  MetricsAccumulator,
  ToolCallMetric,
  CompactionMetric,
  ContextSnapshotMetric,
  CompletionMetric,
  TurnMetric,
  TurnEndCause,
  SessionAggregate
} from './metrics.js'
