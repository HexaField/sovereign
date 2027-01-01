// Public surface of the harness-neutral Sovereign tools: the MCP servers every
// harness reaches, their tool groups, and the per-role MCP server set.

export {
  createSovereignMcpServer,
  createCallMcpServer,
  createForgeMcpServer,
  SUBAGENT_SOVEREIGN_TOOLS,
  type SovereignToolDeps,
  type EmbeddingsToolDeps,
  type TaskMcpDeps,
  type PrWatchMcpDeps,
  type PresenceMcpDeps
} from './mcp-server.js'
export { forgeTools, type ForgeMcpDeps } from './forge-tools.js'
export { decisionTools, DECISION_TOOLS, type DecisionMcpDeps, type DecisionOpenInput } from './decision-tools.js'
export {
  actionTools,
  ACTION_TOOLS,
  type ActionMcpDeps,
  type ActionOpenInput,
  type ActionUpdateInput
} from './action-tools.js'
export { goalTools, GOAL_TOOLS, type GoalMcpDeps, type GoalListInput, type GoalCardLike } from './goal-tools.js'
