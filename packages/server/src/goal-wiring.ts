// The real ports of the goal-state job (plan goal-state-feed.md §4.5). `@sovereign/work-graph` holds the rules and
// takes ports; this file gives it a model, an embedder, the Forge facts and a thread reader. Each is small and
// takes its I/O as an argument, so a test needs no server.

import { createForgeGoalStore, type createForgeMetaStore } from '@sovereign/tasks'
import {
  createGoalRunner,
  createGoalService,
  createIntentionReader,
  GOAL_ASSESSED_EVENT,
  GOAL_CHANGED_EVENT,
  goalCardOf,
  planTextFromDirs,
  readGoalCards,
  resolveScope,
  startGoalTrigger,
  type ConceptImpactPort,
  type EmbeddingPort,
  type ForgeService,
  type GoalCard,
  type GoalEndpoints,
  type GoalJobConfig,
  type GoalModelPort,
  type GoalReadFacts,
  type GoalService,
  type GoalVisibility,
  type IntentionPorts,
  type ScopeSource
} from '@sovereign/work-graph'

const EPOCH = '1970-01-01T00:00:00.000Z'
const DEFAULT_TIMEOUT_MS = 5 * 60_000

export interface ChatCompletionGoalModelOptions {
  /** `configStore.getSecret`. Called only when the endpoint names a key. */
  getSecret(name: string): string
  fetch?: typeof fetch
  /** Longest wait for one answer. Default 5 minutes. */
  timeoutMs?: number
}

/**
 * One non-streaming OpenAI-compatible `/chat/completions` call, JSON mode, temperature 0. The route rule
 * (`routeGoalModel`) has already chosen the endpoint: this adapter sends to `req.target` and nowhere else.
 * `tokens` is the endpoint's `usage.total_tokens` (prompt and reply), else an estimate of 4 characters a token.
 */
export function createChatCompletionGoalModel(opts: ChatCompletionGoalModelOptions): GoalModelPort {
  const doFetch = opts.fetch ?? fetch
  return {
    async complete(req) {
      const key = req.target.apiKeySecret ? opts.getSecret(req.target.apiKeySecret) : ''
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      const onAbort = () => timeout.abort()
      req.signal?.addEventListener('abort', onAbort)
      try {
        const res = await doFetch(`${req.target.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({
            model: req.target.model,
            stream: false,
            max_tokens: req.maxOutputTokens,
            temperature: 0,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: req.system },
              { role: 'user', content: req.prompt }
            ]
          }),
          signal: timeout.signal
        })
        if (!res.ok) throw new Error(`${req.target.endpoint} answered ${res.status}`)
        const body = (await res.json()) as {
          choices?: Array<{ message?: { content?: unknown } }>
          usage?: { total_tokens?: unknown }
        }
        const text = body.choices?.[0]?.message?.content
        if (typeof text !== 'string' || !text) throw new Error(`${req.target.endpoint} sent no reply`)
        const used = body.usage?.total_tokens
        const tokens =
          typeof used === 'number' && used >= 0
            ? used
            : Math.ceil((req.system.length + req.prompt.length + text.length) / 4)
        return { text, tokens }
      } finally {
        clearTimeout(timer)
        req.signal?.removeEventListener('abort', onAbort)
      }
    }
  }
}

/** The real `EmbeddingPort`: `embedText` of `@sovereign/embeddings` (nomic), with the query prefix. */
export function createGoalEmbeddingPort(deps: {
  embed(text: string, prefix: 'search_query'): Promise<{ embedding: number[] }>
}): EmbeddingPort {
  return { embed: async (text) => (await deps.embed(text, 'search_query')).embedding }
}

/** The first user message of a thread, for an intention whose source is a thread. */
export function createFirstUserMessageReader(deps: {
  sessionKeyOf(threadId: string): string | undefined
  history(sessionKey: string): Promise<Array<{ role: string; content: string; timestamp: number }>>
}): (threadId: string) => Promise<{ text: string; at?: string } | undefined> {
  return async (threadId) => {
    const key = deps.sessionKeyOf(threadId)
    if (!key) return undefined
    const turn = (await deps.history(key)).find((t) => t.role === 'user' && t.content.trim())
    if (!turn) return undefined
    return { text: turn.content, ...(turn.timestamp ? { at: new Date(turn.timestamp).toISOString() } : {}) }
  }
}

/**
 * The local checkouts of a repo ("owner/name", any case), from the Forge scope of every membrane: the same discovery
 * that the structure hook uses for a PR card. The first path that holds the repo's remote comes first.
 */
export function createRepoCheckouts(w: {
  forge: Pick<ForgeService, 'membranes' | 'config'>
  scope: ScopeSource
}): (repo: string) => string[] {
  return (repo) => {
    const want = repo.toLowerCase()
    const paths = new Set<string>()
    for (const m of w.forge.membranes()) {
      const c = w.forge.config()
      const scope = resolveScope(w.scope, m, { planDirs: c.planDirs, repos: c.repos })
      for (const r of scope?.repos ?? []) {
        if (r.repo.toLowerCase() !== want) continue
        for (const k of r.checkouts) paths.add(k.path)
      }
    }
    return [...paths]
  }
}

/** The job's facts: the whole membrane graph, not the 21-day window, and the open decisions. */
export function goalFactsReader(
  forge: Pick<ForgeService, 'graph'> & { decisions: Pick<ForgeService['decisions'], 'list'> }
): (membrane: string) => Promise<GoalReadFacts> {
  return async (membrane) => ({
    graph: await forge.graph(membrane, { since: EPOCH }),
    decisions: await forge.decisions.list(membrane, 'open')
  })
}

export interface GoalJobWiring {
  bus: { on(type: string, h: (e: any) => void): () => void; emit(e: any): void }
  /** The Forge meta store: the goal store persists there. */
  meta: ReturnType<typeof createForgeMetaStore>
  config: {
    /** `goals` and `agentBackend.endpoints` read live, so a tuning change applies to the next pass. */
    get<T>(key: string): T
    getSecret(name: string): string
  }
  forge: Pick<ForgeService, 'membranes' | 'config' | 'graph'> & { decisions: Pick<ForgeService['decisions'], 'list'> }
  scope: ScopeSource
  tasks: IntentionPorts['tasks']
  membranes: IntentionPorts['membranes'] & { getMembrane(id: string): { visibility: GoalVisibility } | undefined }
  firstUserMessage: IntentionPorts['threads']['firstUserMessage']
  embed: Parameters<typeof createGoalEmbeddingPort>[0]['embed']
  /**
   * The concept pages that a merged PR shifted (`createConceptImpactPort`). Pass it only when GraphCoder is on.
   * Absent: the job runs without concept facts.
   */
  concepts?: ConceptImpactPort
  /** The membrane of a task (`task.updated` names a task only). Absent: a task edit does not wake the job. */
  taskMembrane?: (taskId: string) => Promise<string | undefined>
  log?: (msg: string) => void
}

export interface GoalJob {
  service: GoalService
  /** The membrane's cards, from the same read the job's pass uses (`readGoalCards`): intention, concept pages, Behind. */
  cards(membrane: string): Promise<GoalCard[]>
  /** Asks for a debounced pass of the membrane, as a bus event does. */
  wake(membrane: string): void
  stop(): void
}

/**
 * Builds the goal-state job, only when `goals.enabled` is true at start (a config change takes a restart; the model,
 * budget and debounce are read live). It owns no route, WebSocket channel or tool: it returns `cards`, `wake` and the
 * service for the read-only routes, the `goals` channel and the `goal_list` tool that bootstrap binds. `w.concepts` is the `ConceptImpactPort`; without it the job has no concept facts.
 */
export function startGoalJob(w: GoalJobWiring): GoalJob | undefined {
  const goals = () => w.config.get<GoalJobConfig & { debounceMs: number }>('goals')
  if (!goals()?.enabled) return undefined
  const service = createGoalService({
    store: createForgeGoalStore(w.meta),
    changed: (membrane) =>
      w.bus.emit({
        type: GOAL_CHANGED_EVENT,
        timestamp: new Date().toISOString(),
        source: 'goals',
        payload: { membrane }
      })
  })
  const intention = createIntentionReader({
    tasks: w.tasks,
    plans: {
      read: (key) => {
        // The plan dirs of any membrane whose scope holds the project; the key names the project.
        for (const m of w.forge.membranes()) {
          const c = w.forge.config()
          const scope = resolveScope(w.scope, m, { planDirs: c.planDirs, repos: c.repos })
          const found = scope && planTextFromDirs(scope.planDirs)(key)
          if (found) return found
        }
        return undefined
      }
    },
    threads: { firstUserMessage: w.firstUserMessage },
    membranes: w.membranes
  })
  const facts = goalFactsReader(w.forge)
  const runner = createGoalRunner({
    goals: service,
    facts,
    intention,
    concepts: w.concepts,
    written: (membrane, goalId) =>
      w.bus.emit({
        type: GOAL_ASSESSED_EVENT,
        timestamp: new Date().toISOString(),
        source: 'goals',
        payload: { membrane, goalId }
      }),
    embeddings: createGoalEmbeddingPort({ embed: w.embed }),
    visibility: (m) => w.membranes.getMembrane(m)?.visibility,
    endpoints: () => w.config.get<GoalEndpoints>('agentBackend.endpoints'),
    config: goals,
    model: createChatCompletionGoalModel({ getSecret: w.config.getSecret }),
    log: w.log
  })
  const trigger = startGoalTrigger({
    bus: w.bus as never,
    run: (m) => runner.run(m),
    membranes: () => w.forge.membranes(),
    taskMembrane: w.taskMembrane,
    debounceMs: () => goals().debounceMs,
    log: w.log
  })
  return {
    service,
    cards: async (membrane) =>
      (await readGoalCards({ goals: service, facts, intention, concepts: w.concepts, log: w.log }, membrane)).cards.map(
        goalCardOf
      ),
    wake: (membrane) => trigger.wake(membrane),
    stop: trigger
  }
}
