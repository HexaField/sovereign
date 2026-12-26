// Where a goal-state turn runs, and how its answer is read (plan goal-state-feed.md §4.5, §9).
//
// The rule is in code, not in a prompt: a private membrane runs only on a model whose endpoint is `local: true`.
// With no such model the run is skipped and the reason is reported. There is no fallback to another route.

/** The slice of `agentBackend.endpoints` the router reads. */
export interface GoalEndpoint {
  baseUrl: string
  /** True when a request never leaves the user's machines. */
  local: boolean
  /** Name of the key in the secret store; never the key. */
  apiKeySecret?: string
}
export type GoalEndpoints = Record<string, GoalEndpoint>

/** `goals.localModel` and `goals.sharedModel` of the config. */
export interface GoalModelChoice {
  endpoint: string
  model: string
}
export interface GoalModelConfig {
  localModel?: GoalModelChoice
  sharedModel?: GoalModelChoice
}

/** A membrane's visibility, as in `@sovereign/membranes`. */
export type GoalVisibility = 'private' | 'shared' | 'public'

export interface GoalModelTarget {
  endpoint: string
  model: string
  baseUrl: string
  local: boolean
  apiKeySecret?: string
}

export type GoalSkipReason = 'no-local-model' | 'endpoint-not-local' | 'no-endpoint' | 'no-model'

export type GoalRoute =
  | { ok: true; route: 'local' | 'shared'; target: GoalModelTarget }
  | { ok: false; reason: GoalSkipReason; text: string }

function targetOf(choice: GoalModelChoice, endpoints: GoalEndpoints): GoalModelTarget | undefined {
  const ep = endpoints[choice.endpoint]
  if (!ep) return undefined
  return {
    endpoint: choice.endpoint,
    model: choice.model,
    baseUrl: ep.baseUrl,
    local: ep.local,
    ...(ep.apiKeySecret ? { apiKeySecret: ep.apiKeySecret } : {})
  }
}

/**
 * The model for one membrane. A private membrane (and one whose visibility is unknown) takes `localModel` and
 * nothing else; its endpoint must be local. A shared or public membrane takes `sharedModel`, else `localModel`.
 */
export function routeGoalModel(
  visibility: GoalVisibility | undefined,
  config: GoalModelConfig,
  endpoints: GoalEndpoints
): GoalRoute {
  if (visibility === 'shared' || visibility === 'public') {
    const choice = config.sharedModel ?? config.localModel
    if (!choice) return { ok: false, reason: 'no-model', text: 'No goal model is set (goals.sharedModel).' }
    const target = targetOf(choice, endpoints)
    if (!target)
      return {
        ok: false,
        reason: 'no-endpoint',
        text: `The endpoint ${choice.endpoint} is not in agentBackend.endpoints.`
      }
    return { ok: true, route: 'shared', target }
  }
  const choice = config.localModel
  if (!choice)
    return {
      ok: false,
      reason: 'no-local-model',
      text: 'This membrane is private and no local goal model is set (goals.localModel). Private goals never use a cloud model.'
    }
  const target = targetOf(choice, endpoints)
  if (!target)
    return {
      ok: false,
      reason: 'no-endpoint',
      text: `The endpoint ${choice.endpoint} is not in agentBackend.endpoints.`
    }
  if (!target.local)
    return {
      ok: false,
      reason: 'endpoint-not-local',
      text: `This membrane is private and the endpoint ${choice.endpoint} is not local. Private goals never use a cloud model.`
    }
  return { ok: true, route: 'local', target }
}

/** One model turn: a system prompt, one user message, one text reply. */
export interface GoalModelRequest {
  target: GoalModelTarget
  system: string
  prompt: string
  maxOutputTokens: number
  signal?: AbortSignal
}

export interface GoalModelReply {
  text: string
  /** Tokens the turn used: its prompt and its reply. What the budget counts. */
  tokens: number
}

/** The server gives the real one (an OpenAI-compatible completion). A test gives a fake. */
export interface GoalModelPort {
  complete(req: GoalModelRequest): Promise<GoalModelReply>
}

/** A reasoning block that some models write before the answer. */
const THINK = /<think>[\s\S]*?<\/think>/g

function plainObject(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function tryParse(s: string): Record<string, unknown> | undefined {
  try {
    return plainObject(JSON.parse(s))
  } catch {
    return undefined
  }
}

/**
 * The JSON object in a model's text: the whole text, or the first balanced `{…}` in it (a code fence or a line of
 * talk around it is ignored). `undefined` when there is none. The caller treats that as a failed run.
 */
export function parseGoalOutput(text: string): Record<string, unknown> | undefined {
  const s = text.replace(THINK, '').trim()
  if (!s) return undefined
  const whole = tryParse(s)
  if (whole) return whole
  for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    for (let i = start; i < s.length; i++) {
      const c = s[i]
      if (inString) {
        if (c === '\\') i++
        else if (c === '"') inString = false
      } else if (c === '"') inString = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) {
        const found = tryParse(s.slice(start, i + 1))
        if (found) return found
        break
      }
    }
  }
  return undefined
}
