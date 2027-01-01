// Sovereign-native MCP server registered with every Claude Code session.
// Wraps Sovereign modules (cron / sessions / agents / notifications /
// planning / meetings / orgs) as thin MCP tools.

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk'
import { actionTools, type ActionMcpDeps } from './action-tools.js'
import { goalTools, type GoalMcpDeps } from './goal-tools.js'
import { skillTools, type SkillMcpDeps } from './skill-tools.js'
import { webSearchTools, type WebSearchMcpDeps } from './web-search-tools.js'
import { decisionTools, type DecisionMcpDeps } from './decision-tools.js'
import { CALL_TILE, TILE_ACTIONS, callTile } from '../call-tile.js'
import { CALL_TOOL_SCHEMAS, SAY, createCallToolExecutor, type CallToolsDeps } from '../local-llm/tools/call.js'
import type { ToolResult } from '../local-llm/tools/index.js'
import { forgeTools, type ForgeMcpDeps } from './forge-tools.js'
import { IMAGE_GENERATE_DESCRIPTION, type ImageGenToolDeps } from '../image-gen/image-gen.js'
import { imageCanvasTools } from '../image-canvas/tools.js'
import { FORGE_TOOLS, PR_WATCH_EVENTS, prWatchCiOnly, type PrWatchEvent } from '@sovereign/core'

/** @sovereign/tasks TASK_STATES (this package does not depend on it). `paused` = set aside: an epic's paused status. */
const TASK_STATES = ['pending', 'in_progress', 'paused', 'completed', 'cancelled'] as const

/**
 * Sovereign modules surfaced to the agent. Each handler is a thin wrapper —
 * no business logic.
 */
export interface SovereignToolDeps {
  cron: {
    /**
     * Schedule a future user-message into a thread. Returns the cron id.
     */
    createUserMessageCron(opts: {
      threadKey: string
      schedule:
        | { kind: 'cron'; expr: string; tz?: string }
        | { kind: 'interval'; everyMs: number }
        | { kind: 'oneshot'; at: string }
      prompt: string
      label?: string
    }): Promise<{ id: string; schedule: string }>
    list(includeDisabled?: boolean): Promise<any[]>
    remove(id: string): Promise<void>
  }
  sessions: {
    list(filter?: { backendKind?: string }): Promise<Array<{ key: string; label?: string; kind?: string }>>
    send(sessionKey: string, text: string): Promise<void>
    history(sessionKey: string, limit?: number): Promise<Array<{ role: string; content: string }>>
  }
  agents: {
    list(
      parentSessionKey?: string
    ): Promise<Array<{ sessionKey: string; label: string; status: string; task?: string }>>
    spawn(
      parentSessionKey: string,
      opts: { task: string; cwd?: string; label?: string; harness?: string; model?: string }
    ): Promise<{ sessionKey: string; harness?: string; model?: string }>
    stop(sessionKey: string): Promise<void>
    /** One line per configured harness profile, for agents_spawn's description. */
    harnesses?(): string[]
  }
  notifications: {
    /** `sessionKey` is the calling session: a thread's notification carries
     *  that thread as its entity, in place of `entityId`. */
    send(opts: { title: string; body?: string; severity?: string; entityId?: string; sessionKey?: string }): {
      id: string
    }
  }
  planning: {
    createIssue(opts: {
      orgId: string
      projectId: string
      remote: string
      title: string
      body?: string
      labels?: string[]
      assignees?: string[]
    }): Promise<{ id: string; orgId: string; projectId: string; title: string }>
    updateIssue(opts: {
      orgId: string
      projectId: string
      issueId: string
      title?: string
      body?: string
      state?: string
      labels?: string[]
    }): Promise<{ id: string; orgId: string; projectId: string; title: string; state: string }>
  }
  orgs: {
    list(): Array<{ id: string; name: string; path: string }>
  }
  meetings: {
    list(orgId: string, limit?: number): Promise<Array<{ id: string; title: string; createdAt: string }>>
    read(
      orgId: string,
      meetingId: string
    ): Promise<{ id: string; title: string; transcript?: string; summary?: string } | null>
  }
  browser: {
    open(opts: {
      url: string
      headed?: boolean
      viewport?: { width: number; height: number }
      sessionId?: string
      gpu?: boolean
      deviceScaleFactor?: number
      signal?: AbortSignal
    }): Promise<{ sessionId: string; url: string; title: string; summary: string }>
    act(
      sessionId: string,
      action: any,
      opts?: { signal?: AbortSignal }
    ): Promise<{
      message: string
      url?: string
      title?: string
      text?: string
      summary?: string
      imageBase64?: string
      imageMime?: string
    }>
    close(sessionId: string): Promise<void>
  }
  /** New threads. When bound, registers `thread_create` (not in the subagent tool set). */
  threads?: {
    /** `membrane` undefined: the calling thread's membrane. `prompt`: delivered like `sessions_send`. */
    create(opts: {
      label: string
      membrane?: string
      prompt?: string
      calledBy?: string
    }): Promise<{ id: string; label: string; membraneId?: string }>
  }
  /** Used by `sovereign.sessions_send` source attribution; optional. */
  currentSessionKey?(): string | undefined
  /** Presence-system integration. When set, registers the presence_reply_*
   *  MCP tools gated to the internal session.
   *  Sourced from `@sovereign/presence` at the wiring layer. */
  presence?: PresenceMcpDeps
  /** Embeddings service. When set, registers `embeddings_search` and
   *  `embeddings_index` tools for semantic retrieval over local content. */
  embeddings?: EmbeddingsToolDeps
  /** Task service. When set, registers the eight task_* MCP tools. */
  tasks?: TaskMcpDeps
  /** PR watcher. When `watch` is bound, registers pr_watch / pr_watch_list / pr_unwatch. */
  prWatch?: PrWatchMcpDeps
  /** Forge rethink runner. When bound, registers the forge_* tools in forge-rethink threads only. */
  forge?: ForgeMcpDeps
  /** Forge decisions. When bound, registers decision_open / decision_close in every thread. */
  decisions?: DecisionMcpDeps
  /** Forge actions. When bound, registers action_list / action_open / action_update / action_done in every thread. */
  actions?: ActionMcpDeps
  /** Goal feed (read-only). When bound (goals.enabled), registers goal_list in every thread. */
  goals?: GoalMcpDeps
  /** Video tiles of call threads. When bound, registers `call_tile`. */
  callTiles?: { tileOf(threadId: string): string | undefined }
  /** Local image generation. `image_generate` is always registered when bound; each call reads config `imageGen` and answers that it is disabled when it is off. */
  imageGen?: ImageGenToolDeps
  /** Skill roots and the caller's backend kind. When bound, registers `skill` for every caller but a Claude Code session. */
  skills?: SkillMcpDeps
  /** SearXNG URL and the caller's backend kind. When bound, registers `web_search` for every caller but a Claude Code session while the URL is set. */
  webSearch?: WebSearchMcpDeps
}

/** What a PR watch can tell a thread about: the fine kinds, plus the `ci` and `reviews` aliases (@sovereign/core). */
export { PR_WATCH_EVENTS, type PrWatchEvent }

/** A ci-only watch times out after at most 2 days; one that follows anything else after 14. */
export const PR_WATCH_CI_MAX_MINUTES = 2880
export const PR_WATCH_MAX_MINUTES = 14 * 24 * 60

export const PR_WATCH_DESCRIPTION = [
  'Watch a GitHub PR (or the CI of a branch or commit) and get told what happens to it. Sovereign polls GitHub itself (no model turns; conditional requests, so a quiet PR costs nothing) and delivers messages into the calling thread through the chat queue, never interrupting a turn. Do not poll or schedule crons for CI or reviews.',
  'Every message costs a turn. Ask only for the events that change your next step, and name that step in label (e.g. "merge after green", "answer Lal\'s review"). There is no default: events is required.',
  'events (one or more):',
  '- ci_failed: CI went red on the head (the first failed check), within a poll (10 s), with the failed checks and links.',
  '- ci_passed: CI settled green on the head (every check finished, confirmed by the next poll).',
  '  Both work for GitHub Actions and commit-status CI such as CircleCI. A watch with only CI kinds ends after the result, whether or not it asked for that result (ci_failed alone ends quietly on green). In a watch that also follows other events, CI is reported once per head commit: with follow (default), a push re-arms it for the new head.',
  '- changes_requested: a review that requests changes, with its body.',
  '- approved: an approving review (bots too).',
  '- comments: new comments by humans: issue comments, inline review comments, and COMMENTED reviews.',
  '- bot_comments: the same from bots (a login ending in [bot] or with a bot name segment, e.g. lal-bot).',
  '- state: the PR merged, closed, reopened, or turned draft or ready. A merge or close always ends a watch that follows anything but CI, with a last message.',
  'Aliases: ci = ci_failed + ci_passed; reviews = every submitted review (changes_requested, approved, commented, dismissed), from anyone.',
  'Everything but CI needs a pr; a branch or sha watch takes CI kinds only.',
  'Batching: comments, reviews and state changes are collected into ONE message, sent once nothing new arrived for 60 s, or 5 minutes after the first (so a burst of inline comments arrives together). Each entry gives the kind, author, time, file:line for inline comments, the body (cut to about 1,500 characters) and a link. CI messages stay separate.',
  "Trust: only authors on the thread's membrane's forge.trustedAuthors list get their text into a message (no list configured: everyone). For anyone else the entry reads only \"<kind> by <login> (untrusted), not read\"; an untrusted PR author's title is left out too.",
  "Own login: comments and inline comments by the watcher's own GitHub login (the gh account) are ignored: they are the agents' own replies, and waking on them would loop. Reviews submitted from that login ARE delivered (the user reviews from it), with their new inline comments; an empty COMMENTED review that only wraps a reply is skipped.",
  'One watch per thread and target: a second pr_watch on a PR, branch or sha this thread already watches updates that watch (events are added, the label, follow and checks are replaced, the later expiry is kept, cursors stay) instead of adding another; ask for CI again and it is re-armed for the current head. Do not call pr_watch again just to change what you hear: add the events to the same target. A sha that is the head of a PR you watch needs no watch of its own: ask for ci on the PR. A newer CI report for the same PR replaces an older one still waiting in the queue.',
  `Lifetime: a CI-only watch ends with its CI result (timeout default 720, max ${PR_WATCH_CI_MAX_MINUTES} minutes). A watch with any other event lives until the PR merges or closes, it times out (default 7 days, max 14 days = ${PR_WATCH_MAX_MINUTES} minutes), or pr_unwatch.`
].join('\n')

const prWatchSchema = {
  repo: z.string().describe('GitHub repo slug, e.g. "coasys/ad4m".'),
  pr: z.number().int().positive().optional().describe('PR number. Give exactly one of pr, branch, sha.'),
  branch: z.string().optional().describe('Branch name (ci only).'),
  sha: z.string().optional().describe('Commit SHA (ci only).'),
  events: z
    .array(z.enum(PR_WATCH_EVENTS))
    .min(1)
    .describe(
      'Required, no default. Only what changes your next step: ci_failed, ci_passed, changes_requested, approved, comments (humans), bot_comments, state; aliases ci, reviews.'
    ),
  checks: z
    .array(z.string())
    .optional()
    .describe(
      'Only these checks count (case-insensitive substring of the check name, e.g. "integration-tests-js"). Waits until each one has appeared and finished.'
    ),
  follow: z
    .boolean()
    .optional()
    .describe('For a PR or branch: move to the new head commit after a push. Default true.'),
  timeoutMinutes: z
    .number()
    .int()
    .min(5)
    .max(PR_WATCH_MAX_MINUTES)
    .optional()
    .describe(
      `Give up after this long. CI kinds only: default 720, max ${PR_WATCH_CI_MAX_MINUTES}. With any other event: default 10080 (7 days), max ${PR_WATCH_MAX_MINUTES}.`
    ),
  label: z
    .string()
    .optional()
    .describe('The step this watch waits for, e.g. "merge after green". Shown in every message.')
}

/** Subset of the server's PR watcher the MCP layer needs. Methods are bound
 *  after the chat layer exists, so the object is shared and filled late. */
export interface PrWatchMcpDeps {
  watch?(opts: {
    threadKey: string
    repo: string
    target: { kind: 'pr'; number: number } | { kind: 'branch'; name: string } | { kind: 'sha'; sha: string }
    events: PrWatchEvent[]
    follow?: boolean
    checks?: string[]
    label?: string
    timeoutMinutes?: number
  }): Promise<unknown>
  list?(threadKey?: string): unknown[]
  unwatch?(id: string): boolean
}

/** Subset of @sovereign/embeddings the MCP layer needs. Kept inline so this
 *  package doesn't depend on @sovereign/embeddings directly. */
export interface EmbeddingsToolDeps {
  search(
    query: string,
    opts?: { collection?: string; source?: string; limit?: number }
  ): Promise<Array<{ content: string; source: string; score: number; metadata: Record<string, unknown> }>>
  index(content: string, opts: { source: string; collection?: string }): Promise<{ chunksIndexed: number }>
  listCollections(): Promise<Array<{ collection: string; count: number }>>
  healthy(): Promise<boolean>
}

/** Subset of @sovereign/presence the MCP layer needs. Kept inline so this
 *  package doesn't depend on @sovereign/presence directly. */
export interface PresenceMcpDeps {
  /** The internal thread's bare id, or null when none. Gates `presence_reply_*`. */
  internalThreadId(): string | null
  /** The gateway thread's bare id, or null when none. */
  gatewayThreadId(): string | null
  tools: {
    reply_voice(text: string, opts?: { deviceId?: string }): Promise<unknown>
    reply_ad4m(text: string, opts?: { perspectiveUuid?: string; channelAddress?: string }): Promise<unknown>
  }
}

/** Subset of @sovereign/tasks the MCP layer needs. Kept inline so this
 *  package doesn't depend on @sovereign/tasks directly. */
export interface TaskMcpDeps {
  create(opts: {
    name: string
    description?: string
    parentTaskIds?: string[]
    tags?: string[]
    autoAssign?: boolean
    sourceThreadId: string
    provider?: Record<string, unknown>
    /** Membrane id; the server defaults it to the calling thread's membrane. */
    membrane?: string | null
    /** Create the task as a work stream. */
    isStream?: boolean
  }): Promise<{ id: string; name: string; state: string; threadId: string | null }>
  update(
    taskId: string,
    opts: {
      state?: string
      transientState?: string
      name?: string
      description?: string
      threadId?: string | null
      tags?: string[]
      sourceThreadId: string
      provider?: Record<string, unknown>
    }
  ): Promise<Record<string, unknown>>
  get(taskId: string): Promise<Record<string, unknown> | null>
  list(filter?: {
    state?: string
    threadId?: string | null
    parentId?: string
    rootsOnly?: boolean
    membrane?: string
    repo?: string
    workstream?: string
    providerKind?: 'change' | 'issue' | 'plan' | 'none'
    isStream?: boolean
  }): Promise<Array<Record<string, unknown>>>
  link(parentId: string, childId: string, sourceThreadId: string): Promise<void>
  unlink(parentId: string, childId: string, sourceThreadId: string): Promise<void>
  summary(resolveLabel?: (threadId: string) => string | undefined): Promise<Record<string, unknown>>
  /** Import a PR, issue or plan as a task (idempotent). Returns { task, created }. */
  importItem?(opts: {
    ref?: string
    url?: string
    plan?: { project: string; path: string; name?: string }
    threadId?: string
    parentTaskIds?: string[]
    tags?: string[]
    prompt?: string
    membrane?: string
    sourceThreadId: string
  }): Promise<Record<string, unknown>>
  /** Send a prompt to a task's assigned thread. */
  sendPrompt?(taskId: string, prompt: string): Promise<void>
}

const okText = (text: string) => ({ content: [{ type: 'text' as const, text }] })
const okJson = (obj: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj, null, 2) }] })

/**
 * Strip the canonical-key prefix so the value matches what
 * `cron.createUserMessageCron` expects (bare thread name).
 *
 *   `agent:main:thread:neural-nets` → `neural-nets`
 *   `agent:main:main`               → `main`
 *   `v2-app`                        → `v2-app`  (already bare, untouched)
 */
function bareThreadKey(key: string): string {
  if (key === 'agent:main:main') return 'main'
  if (key.startsWith('agent:main:thread:')) return key.slice('agent:main:thread:'.length)
  return key
}

/**
 * Return the bare thread key of the calling session.
 * Every MCP instance receives a fixed `currentSessionKey` at creation time
 * via the `?session=` HTTP parameter. Throws when no session attribution
 * exists — indicates a wiring bug.
 */
function getCallingThreadKey(deps: SovereignToolDeps): string {
  const current = deps.currentSessionKey?.()
  if (!current) {
    throw new Error('cron_create: no calling session — cannot determine target thread.')
  }
  return bareThreadKey(current)
}

/** Tools exposed to subagents (local-LLM workers). Deliberately narrow —
 *  subagents do implementation work and only need browser automation and
 *  local semantic search. Orchestration tools (cron, sessions, agents,
 *  presence, planning, orgs) stay on the main thread. */
export const SUBAGENT_SOVEREIGN_TOOLS = [
  'browser_open',
  'browser_act',
  'browser_close',
  'embeddings_search',
  'embeddings_index'
] as const

const CALL_TILE_SHAPE = {
  action: z.enum(TILE_ACTIONS).describe('get the HTML, set the whole screen, patch one element, or reset.'),
  id: z.string().optional().describe('patch: the id of the element, such as "card".'),
  html: z.string().optional().describe('HTML for set (the whole screen) or patch (that element).')
}

const fromToolResult = (r: ToolResult) => (r.error ? { ...okText(r.error), isError: true } : okText(r.content))

/**
 * The whole MCP server of a call session (claude-code): the call tools in `tools`, run by the
 * same executor as the local-llm call profile. Any other tool name is unknown to it.
 */
export function createCallMcpServer(deps: CallToolsDeps, tools: readonly string[]): McpSdkServerConfigWithInstance {
  const execute = createCallToolExecutor(deps, tools.includes(SAY) ? SAY : undefined)
  // The speech of a `say` is the session's event stream's job (events.ts): here it only succeeds.
  const run = (name: string, args: Record<string, unknown>): Promise<ToolResult> =>
    name === SAY && String(args.text ?? '').trim() ? Promise.resolve({ content: 'Said.' }) : execute(name, args)
  const shapes: Record<string, z.ZodRawShape> = {
    say: { text: z.string().describe('What to say: one or two short sentences.') },
    ask_presence: { question: z.string().describe('One short question.') },
    read_presence: { limit: z.number().int().optional().describe('Messages to return.') },
    [CALL_TILE]: CALL_TILE_SHAPE,
    leave_call: {}
  }
  return createSdkMcpServer({
    name: 'sovereign',
    version: '1.0.0',
    tools: CALL_TOOL_SCHEMAS.map((s) => s.function)
      .filter((f) => tools.includes(f.name) && f.name in shapes)
      .map((f) => tool(f.name, f.description, shapes[f.name], async (args) => fromToolResult(await run(f.name, args)))),
    alwaysLoad: true
  })
}

export function createSovereignMcpServer(
  deps: SovereignToolDeps,
  opts?: { include?: readonly string[]; name?: string; instructions?: string }
): McpSdkServerConfigWithInstance {
  const tools: any[] = [
    // ── cron ──────────────────────────────────────────────────────────────
    tool(
      'cron_create',
      'Schedule a future user-message into the calling thread.',
      {
        when: z
          .object({
            kind: z.enum(['cron', 'interval', 'oneshot']),
            expr: z.string().optional().describe('Cron expression when kind=cron.'),
            tz: z.string().optional(),
            everyMs: z.number().optional().describe('Interval in ms when kind=interval.'),
            at: z.string().optional().describe('ISO8601 timestamp when kind=oneshot.')
          })
          .describe('Schedule: { kind: "cron", expr } | { kind: "interval", everyMs } | { kind: "oneshot", at }.'),
        prompt: z
          .string()
          .describe('The user-message text to deliver at fire time. Sovereign wraps it with a [Cron: …] envelope.'),
        label: z.string().optional()
      },
      async (args) => {
        const sched: any = args.when
        if (sched.kind === 'cron' && !sched.expr) throw new Error('cron_create: kind=cron requires expr')
        if (sched.kind === 'interval' && !sched.everyMs) throw new Error('cron_create: kind=interval requires everyMs')
        if (sched.kind === 'oneshot' && !sched.at) throw new Error('cron_create: kind=oneshot requires at')
        const threadKey = getCallingThreadKey(deps)
        const result = await deps.cron.createUserMessageCron({
          threadKey,
          schedule: sched,
          prompt: args.prompt,
          label: args.label
        })
        return okJson({ id: result.id, schedule: result.schedule, threadKey })
      }
    ),
    tool(
      'cron_list',
      'List Sovereign-managed cron jobs, optionally filtered to a specific thread.',
      {
        threadKey: z.string().optional()
      },
      async (args) => {
        const all = await deps.cron.list(true)
        const filtered = args.threadKey ? all.filter((j: any) => j.threadKey === args.threadKey) : all
        return okJson({ crons: filtered })
      }
    ),
    tool('cron_delete', 'Cancel a Sovereign cron job by id.', { id: z.string() }, async (args) => {
      await deps.cron.remove(args.id)
      return okText(`Removed cron ${args.id}.`)
    }),

    // ── sessions ──────────────────────────────────────────────────────────
    tool(
      'sessions_list',
      'List Sovereign sessions/threads visible across enabled backends.',
      {
        backendKind: z.enum(['claude-code', 'local-llm']).optional()
      },
      async (args) => {
        const list = await deps.sessions.list(args.backendKind ? { backendKind: args.backendKind } : undefined)
        return okJson({ sessions: list })
      }
    ),
    tool(
      'sessions_send',
      'Deliver a user message into another Sovereign thread. Use this to coordinate across threads instead of asking the user to relay.',
      {
        sessionKey: z.string().describe('Target session key — canonical (agent:main:thread:<x>) or bare thread name.'),
        text: z.string()
      },
      async (args) => {
        await deps.sessions.send(args.sessionKey, args.text)
        return okText(`Sent to ${args.sessionKey}.`)
      }
    ),
    ...(deps.threads
      ? [
          tool(
            'thread_create',
            "Create a new Sovereign thread. `membrane` defaults to this thread's membrane, and the thread shows under that membrane's workspaces. An optional `prompt` is delivered to the new thread as its first message, like sessions_send. Returns the new thread's id, label and membrane.",
            {
              label: z.string().min(1).describe('Display name of the new thread.'),
              membrane: z.string().optional().describe("Membrane id; default this thread's membrane."),
              prompt: z.string().optional().describe('First message to deliver to the new thread.')
            },
            async (args) => {
              const current = deps.currentSessionKey?.()
              try {
                const thread = await deps.threads!.create({
                  label: args.label,
                  membrane: args.membrane,
                  prompt: args.prompt,
                  calledBy: current ? bareThreadKey(current) : undefined
                })
                return okJson({ id: thread.id, label: thread.label, membrane: thread.membraneId ?? null })
              } catch (err) {
                return { ...okText((err as Error).message), isError: true }
              }
            }
          )
        ]
      : []),
    tool(
      'sessions_history',
      'Read recent turns from another Sovereign thread for context.',
      {
        sessionKey: z.string(),
        limit: z.number().int().min(1).max(200).optional().default(20)
      },
      async (args) => {
        const turns = await deps.sessions.history(args.sessionKey, args.limit ?? 20)
        return okJson({ turns })
      }
    ),

    // ── browser ───────────────────────────────────────────────────────────
    tool(
      'browser_open',
      'Open a managed browser session at a URL. Returns a sessionId you pass to browser_act / browser_close. The summary lists interactive elements with `[r1]`, `[r2]` refs you can target in subsequent acts. Close the session when you are done. A session closes by itself after 15 min with no use. A maximum of 4 sessions can be open; the error at the limit lists them. The browser is the Playwright Chromium. `environment` in the result shows the renderer. `hardware: false` means software rendering. Set `gpu: true` to use the GPU.',
      {
        url: z.string().describe('URL to navigate to immediately.'),
        headed: z.boolean().optional().describe('Show the browser window (default: headless).'),
        viewport: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
        sessionId: z.string().optional().describe('Reuse an existing browser session id (re-navigates to url).'),
        gpu: z.boolean().optional().describe('Render with the GPU (default: software).'),
        deviceScaleFactor: z.number().positive().max(4).optional().describe('Device pixel ratio (default: 1).')
      },
      async (args, extra) => {
        const result = await deps.browser.open({
          url: args.url,
          headed: args.headed,
          viewport: args.viewport,
          sessionId: args.sessionId,
          gpu: args.gpu,
          deviceScaleFactor: args.deviceScaleFactor,
          // Aborts when the client cancels the call, for example at its timeout.
          signal: (extra as { signal?: AbortSignal } | undefined)?.signal
        })
        return okJson(result)
      }
    ),
    tool(
      'browser_act',
      "Act on an open browser session. The `action` is a discriminated union — pick a `kind` and the fields that go with it. Kinds: 'navigate' (url, waitUntil?), 'click' (ref|selector|{x,y}, doubleClick?, button?), 'type' (text, ref|selector, submit?), 'fill' (text, ref|selector), 'press' (key, ref?|selector?), 'hover' (ref|selector), 'scroll' (deltaX?, deltaY?, ref?|selector?), 'wait' (timeMs?|selector?|loadState?), 'snapshot' (mode?: 'aria'|'text'), 'screenshot' (fullPage?, selector?), 'evaluate' (fn: JS string returning JSON-serializable value), 'extract' (selector?), 'close', 'metrics' (op: 'start'|'read'), 'trace' (op: 'start'|'mark'|'stop'|'analyze'), 'input' (steps), 'emulate' (viewport?, deviceScaleFactor?, userAgent?, touch?, reducedMotion?, colorScheme?, reset?), 'throttle' (cpuRate?, network?). Performance: 'metrics' read gives style, layout, task and script changes since start, and the DOM node count. 'trace' start (level?: 'summary'|'causes') records the page. Use 'causes' to see which class changed and which selectors cost time. 'mark' (name) starts a named interaction. 'stop' returns a summary: main thread time, long tasks, frames, restyled elements and layouts for each interaction, and the source lines that caused style work. It saves the full trace (`tracePath`). 'analyze' (path) summarizes a DevTools trace file from the uploads or traces directory. One trace can run at a time in each browser. Use 'input' for interactions that you measure. It sends events on a clock and does not wait for the page. The other kinds wait, so they hide lag. A step is {type:'move', path, durationMs, hz?}, {type:'drag', path, durationMs, hz?, button?}, {type:'wheel', at, deltaX?, deltaY?, durationMs?, hz?, modifiers?}, {type:'pinch', at, scale, source?: 'trackpad'|'touch', speed?}, {type:'pause', ms} or {type:'mark', name}. A target (`at`, or an item of `path`) is {x,y}, {ref} or {selector}. `path` needs two or more targets. `hz` is 120 by default. `deltaX` and `deltaY` are totals. Add modifiers ['ctrl'] to a wheel step for a trackpad zoom. A mark step needs a running trace. The result is {sent, durationMs, lateMs}. A large `lateMs` means that the run is not reliable. 'trace' stop and analyze accept budgets: [{interaction, maxElementsPerRecalc?, maxElementsPerInputEvent?, maxRecalcsPerFrame?, maxLayoutsPerFrame?, maxForcedLayouts?, maxDomNodes?, maxDomNodeGrowth?}]. They return `violations`. An empty list means that all budgets passed. An interaction with no input or no frames fails. 'analyze' has no DOM node counts. 'throttle' cpuRate 4 makes the CPU 4 times slower; 1 is off. `network` is 'off', 'offline' or {latencyMs, downKbps, upKbps}. 'emulate' reset goes back to the values of open. Reload the page after a change of `touch`.",
      {
        sessionId: z.string(),
        action: z
          .object({
            kind: z.enum([
              'navigate',
              'click',
              'type',
              'fill',
              'press',
              'hover',
              'scroll',
              'wait',
              'snapshot',
              'screenshot',
              'evaluate',
              'extract',
              'close',
              'metrics',
              'trace',
              'input',
              'emulate',
              'throttle'
            ])
          })
          .catchall(z.unknown())
          .describe('Action object — see the tool description for shape per kind.')
      },
      async (args, extra) => {
        const result = await deps.browser.act(args.sessionId, args.action as any, {
          signal: (extra as { signal?: AbortSignal } | undefined)?.signal
        })
        // Don't dump base64 image into the text payload (huge); summarize and
        // return both text + image as separate content blocks when present.
        const summary: Record<string, unknown> = {
          message: result.message,
          url: result.url,
          title: result.title
        }
        if (result.text)
          summary.text = result.text.length > 4000 ? result.text.slice(0, 4000) + '\n…(truncated)' : result.text
        if (result.summary) summary.summary = result.summary
        const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
          { type: 'text', text: JSON.stringify(summary, null, 2) }
        ]
        if (result.imageBase64 && result.imageMime) {
          content.push({ type: 'image', data: result.imageBase64, mimeType: result.imageMime })
        }
        return { content }
      }
    ),
    tool(
      'browser_close',
      'Close a managed browser session and release its tab.',
      { sessionId: z.string() },
      async (args) => {
        await deps.browser.close(args.sessionId)
        return okText(`Closed browser session ${args.sessionId}.`)
      }
    ),

    // ── subagents ─────────────────────────────────────────────────────────
    tool(
      'agents_spawn',
      'Delegate a task to a subagent. The subagent runs as its own session in `cwd` (a repo or worktree), with SUBAGENT.md and the repo AGENTS.md as its context, and codegraph, semble, code-edit, browser and the built-in file tools. It never commits, spawns subagents or does destructive actions. The call returns at once with the subagent session key. When the subagent ends, its final report arrives in this thread as one message ([Subagent done: …] or [Subagent failed: …]); end your turn and wait for it. Put every fact the subagent needs in `task`: it does not see this conversation. Max 4 running per thread; time limit 4 h unless config `agentBackend.subagentDefaults.timeoutMinutes` sets another.\n\n' +
        "`harness` picks a profile from config `agentBackend.harnesses`. It wins over the thread's own subagent harness setting; without it the thread's setting applies, else `agentBackend.subagentDefaults.harness`, else claude. The result names the harness and model the run uses: a claude-adapter profile runs a Claude Code session, a local-llm one the local backend, and any other a CLI agent (Devin, Codex, OpenCode, Pi) run by Sovereign. A non-claude run needs a `cwd` under its profile's allowedRoots; ~/.sovereign (private notes and data) is refused unless the profile's endpoint is local. It gets the MCP tools only where its line says MCP yes: otherwise put every fact in `task`." +
        ((deps.agents.harnesses?.() ?? []).length
          ? `\n\nHarness profiles (\`harness\`):\n${deps.agents.harnesses!()
              .map((l) => `- ${l}`)
              .join('\n')}`
          : ''),
      {
        task: z.string().describe('The complete, self-contained task.'),
        cwd: z
          .string()
          .optional()
          .describe(
            'Absolute working directory for the subagent. Default ~/workspaces. Required for a non-claude harness.'
          ),
        label: z.string().optional().describe('Short name shown in the UI and in the result message.'),
        harness: z
          .string()
          .optional()
          .describe(
            'A harness profile name (listed above). Wins over the thread subagent harness setting and the global default.'
          ),
        model: z
          .string()
          .optional()
          .describe(
            "Model id for the harness (for example swe-2-high for devin). Wins over the thread and global subagent model settings; default the profile's model."
          )
      },
      async (args) => {
        const parent = deps.currentSessionKey?.()
        if (!parent) throw new Error('agents_spawn: no calling session')
        const result = await deps.agents.spawn(parent, {
          task: args.task,
          cwd: args.cwd,
          label: args.label,
          ...(args.harness ? { harness: args.harness } : {}),
          ...(args.model ? { model: args.model } : {})
        })
        return okJson({ ...result, note: 'Result arrives as a message in this thread.' })
      }
    ),
    tool(
      'agents_stop',
      'Stop a running subagent started by agents_spawn. The thread receives a [Subagent failed: … stopped by the parent] message.',
      { sessionKey: z.string() },
      async (args) => {
        await deps.agents.stop(args.sessionKey)
        return okText(`Stopped ${args.sessionKey}.`)
      }
    ),
    tool(
      'agents_list',
      'List live subagents, optionally filtered to a specific parent.',
      { parentSessionKey: z.string().optional() },
      async (args) => {
        const list = await deps.agents.list(args.parentSessionKey)
        return okJson({ agents: list })
      }
    ),

    // ── notifications ─────────────────────────────────────────────────────
    tool(
      'notifications_send',
      'Notify the user: it appears on their phone and desktop, and is read aloud (title, then body) on the device ' +
        'they last used unless that device is muted. This is the only way a background run (cron, subagent report, ' +
        'restart) reaches them. Write title and body as short plain sentences.',
      {
        title: z.string(),
        body: z.string().optional(),
        severity: z.enum(['info', 'warning', 'error']).optional().default('info'),
        entityId: z.string().optional().describe('Ignored when you run in a thread: the notification links to it.')
      },
      async (args) => {
        const result = deps.notifications.send({
          title: args.title,
          body: args.body,
          severity: args.severity,
          entityId: args.entityId,
          sessionKey: deps.currentSessionKey?.()
        })
        return okJson({ id: result.id })
      }
    ),

    // ── planning / issues ─────────────────────────────────────────────────
    tool(
      'create_issue',
      'Create an issue / planning node in a Sovereign org/project. Routes through the planning service.',
      {
        orgId: z.string(),
        projectId: z.string(),
        remote: z.string().describe('Remote name (e.g. "origin").'),
        title: z.string(),
        body: z.string().optional(),
        labels: z.array(z.string()).optional(),
        assignees: z.array(z.string()).optional()
      },
      async (args) => {
        const issue = await deps.planning.createIssue(args)
        return okJson(issue)
      }
    ),
    tool(
      'update_planning_node',
      'Update an existing planning node / issue.',
      {
        orgId: z.string(),
        projectId: z.string(),
        issueId: z.string(),
        title: z.string().optional(),
        body: z.string().optional(),
        state: z.enum(['open', 'closed']).optional(),
        labels: z.array(z.string()).optional()
      },
      async (args) => {
        const issue = await deps.planning.updateIssue(args)
        return okJson(issue)
      }
    ),

    // ── orgs ──────────────────────────────────────────────────────────────
    tool('list_orgs', 'List Sovereign orgs/workspaces.', {}, async () => okJson({ orgs: deps.orgs.list() })),

    // ── meetings ──────────────────────────────────────────────────────────
    tool(
      'read_meeting',
      'Read a meeting transcript or summary by id, or list recent meetings when no id is provided.',
      {
        orgId: z.string(),
        meetingId: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional()
      },
      async (args) => {
        if (args.meetingId) {
          const meeting = await deps.meetings.read(args.orgId, args.meetingId)
          if (!meeting) return okText(`Meeting ${args.meetingId} not found in org ${args.orgId}.`)
          return okJson(meeting)
        }
        const list = await deps.meetings.list(args.orgId, args.limit ?? 20)
        return okJson({ meetings: list })
      }
    )
  ]

  // ── embeddings (only registered when wired) ─────────────────────────────
  if (deps.embeddings) {
    const emb = deps.embeddings
    tools.push(
      tool(
        'embeddings_search',
        'Search local embedded content by natural language query. Returns the most semantically similar chunks with relevance scores. All data stays on-machine — nothing leaves the box.',
        {
          query: z.string().describe('Natural language search query.'),
          collection: z
            .string()
            .optional()
            .describe('Filter to a specific collection (e.g. "daily-notes", "membranes"). Omit to search all.'),
          source: z
            .string()
            .optional()
            .describe('Filter to a specific source (e.g. a file path). Omit to search all sources.'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .default(10)
            .describe('Maximum number of results to return. Default: 10.')
        },
        async (args) => {
          const results = await emb.search(args.query, {
            collection: args.collection,
            source: args.source,
            limit: args.limit
          })
          if (results.length === 0) return okText('No matching content found.')
          return okJson({ results, totalResults: results.length })
        }
      ),
      tool(
        'embeddings_index',
        'Index text content into the local vector store for later semantic search. Chunks the content, embeds it locally, and stores it. Use this to make documents, notes, or any text searchable.',
        {
          content: z.string().describe('The text content to index.'),
          source: z.string().describe('Source identifier — typically a file path, URL, or descriptive label.'),
          collection: z.string().optional().default('default').describe('Collection to index into. Default: "default".')
        },
        async (args) => {
          const result = await emb.index(args.content, {
            source: args.source,
            collection: args.collection
          })
          return okJson({ indexed: true, chunksIndexed: result.chunksIndexed, source: args.source })
        }
      ),
      tool('embeddings_collections', 'List all embedding collections with document counts.', {}, async () => {
        const collections = await emb.listCollections()
        return okJson({ collections })
      }),
      tool(
        'embeddings_health',
        'Check whether the local embedding server (nomic-embed-text) responds.',
        {},
        async () => {
          const ok = await emb.healthy()
          return okJson({ healthy: ok })
        }
      )
    )
  }

  // ── tasks (only registered when wired) ──────────────────────────────────
  if (deps.tasks) {
    const tasks = deps.tasks
    tools.push(
      tool(
        'task_create',
        'Create a holonic task. Assigns to the calling thread by default. Returns the new task.',
        {
          name: z.string().describe('Short imperative title for the task.'),
          description: z.string().optional().describe('What needs doing (markdown).'),
          parentTaskIds: z.array(z.string()).optional().describe('IRIs of parent tasks (holonic — many-to-many).'),
          tags: z.array(z.string()).optional().describe('Freeform labels.'),
          autoAssign: z.boolean().optional().default(true).describe('Assign to the calling thread. Defaults to true.'),
          stream: z
            .boolean()
            .optional()
            .describe('Create a work stream: a task whose children are its members. Streams are never auto-assigned.'),
          membrane: z.string().optional().describe("Membrane id. Default: the calling thread's membrane.")
        },
        async (args) => {
          const sourceThreadId = deps.currentSessionKey?.() ? bareThreadKey(deps.currentSessionKey()!) : 'unknown'
          const result = await tasks.create({
            name: args.name,
            description: args.description,
            parentTaskIds: args.parentTaskIds,
            tags: args.tags,
            autoAssign: args.stream ? false : args.autoAssign,
            ...(args.stream ? { isStream: true } : {}),
            ...(args.membrane ? { membrane: args.membrane } : {}),
            sourceThreadId
          })
          return okJson(result)
        }
      ),
      tool(
        'task_update',
        'Update task properties. Sets updatedAt automatically. Emits typed bus events for state, thread, and transient changes.',
        {
          taskId: z.string().describe('The task IRI to update.'),
          state: z
            .enum(TASK_STATES)
            .optional()
            .describe(
              "New task state. paused = set aside (a work stream's paused status); cancelled archives a stream."
            ),
          transientState: z
            .string()
            .optional()
            .describe(
              'The status line the Forge shows on the item: one short sentence (two at most) for the user on where the work stands now and what comes next. Keep it current as the work moves. task_import gives the task of a PR or issue.'
            ),
          name: z.string().optional(),
          description: z.string().optional(),
          threadId: z.string().nullable().optional().describe('Reassign (string) or unassign (null).'),
          tags: z.array(z.string()).optional().describe('Replaces the entire tag set.')
        },
        async (args) => {
          const sourceThreadId = deps.currentSessionKey?.() ? bareThreadKey(deps.currentSessionKey()!) : 'unknown'
          const result = await tasks.update(args.taskId, {
            state: args.state,
            transientState: args.transientState,
            name: args.name,
            description: args.description,
            threadId: args.threadId,
            tags: args.tags,
            sourceThreadId
          })
          return okJson(result)
        }
      ),
      tool(
        'task_get',
        'Retrieve a single task with its full relationship graph (parents, children, tags).',
        {
          taskId: z.string().describe('The task IRI to retrieve.')
        },
        async (args) => {
          const result = await tasks.get(args.taskId)
          if (!result) return okText(`Task not found: ${args.taskId}`)
          return okJson(result)
        }
      ),
      tool(
        'task_list',
        'List tasks. Filters combine: state, thread, parent, roots-only, membrane, repo, work stream, provider kind, streams only.',
        {
          state: z.enum(TASK_STATES).optional(),
          threadId: z.string().nullable().optional().describe('Filter by assigned thread (null = unassigned).'),
          parentId: z.string().optional().describe('Only direct children of this task.'),
          rootsOnly: z.boolean().optional().describe('Only tasks with no parents.'),
          membrane: z.string().optional().describe('Only tasks of this membrane.'),
          repo: z.string().optional().describe('Only PR/issue tasks of this "owner/name" repo.'),
          workstream: z
            .string()
            .optional()
            .describe("A work stream's task IRI: every task below it, through nested streams."),
          providerKind: z
            .enum(['change', 'issue', 'plan', 'none'])
            .optional()
            .describe('change = PR, issue, plan, or none (task-only work).'),
          streamsOnly: z.boolean().optional().describe('Only work streams.')
        },
        async (args) => {
          const result = await tasks.list({
            state: args.state,
            threadId: args.threadId,
            parentId: args.parentId,
            rootsOnly: args.rootsOnly,
            membrane: args.membrane,
            repo: args.repo,
            workstream: args.workstream,
            providerKind: args.providerKind,
            ...(args.streamsOnly ? { isStream: true } : {})
          })
          return okJson(result)
        }
      ),
      tool(
        'task_link',
        'Add a holonic parent/child relationship. Rejects cycles.',
        {
          parentId: z.string().describe('Parent task IRI.'),
          childId: z.string().describe('Child task IRI.')
        },
        async (args) => {
          const sourceThreadId = deps.currentSessionKey?.() ? bareThreadKey(deps.currentSessionKey()!) : 'unknown'
          await tasks.link(args.parentId, args.childId, sourceThreadId)
          return okJson({ linked: true })
        }
      ),
      tool(
        'task_unlink',
        'Remove a holonic parent/child relationship.',
        {
          parentId: z.string().describe('Parent task IRI.'),
          childId: z.string().describe('Child task IRI.')
        },
        async (args) => {
          const sourceThreadId = deps.currentSessionKey?.() ? bareThreadKey(deps.currentSessionKey()!) : 'unknown'
          await tasks.unlink(args.parentId, args.childId, sourceThreadId)
          return okJson({ unlinked: true })
        }
      ),
      tool(
        'task_subscribe',
        'Subscribe the calling thread to task events matching a filter. Returns a subscription id. (Requires AD4M waker — currently a placeholder for manual bus subscription.)',
        {
          taskId: z.string().optional().describe('Watch a specific task.'),
          threadId: z.string().optional().describe('Watch all tasks assigned to a thread.'),
          state: z.enum(TASK_STATES).optional().describe('Watch for transitions to this state.')
        },
        async (_args) => {
          // Subscriptions require AD4M waker integration; until then the
          // tool records nothing and says so.
          return okJson({
            subscriptionId: `sub-${Date.now()}`,
            note: 'Task event subscriptions are not delivered yet (AD4M waker integration pending).'
          })
        }
      ),
      tool(
        'task_summary',
        'Read-only snapshot of the operational landscape: in-flight tasks, recently completed, and unassigned work.',
        {},
        async () => {
          const result = await tasks.summary()
          return okJson(result)
        }
      )
    )

    // ── Import + prompt tools (only when importItem/sendPrompt wired) ───
    if (tasks.importItem) {
      const importItem = tasks.importItem
      tools.push(
        tool(
          'task_import',
          'Track a GitHub PR, a GitHub issue or a plan as a task. Idempotent: an item already tracked returns its existing task (created: false). Give exactly one of ref, url or plan. A PR is polled for CI/review changes. With threadId, assigns that thread and sends it a prompt (yours, or a default telling it to fetch and work the item).',
          {
            ref: z
              .string()
              .optional()
              .describe(
                'Item key: "github:github.com/owner/name#123" or the shorthand "owner/name#123" (PR or issue).'
              ),
            url: z.string().optional().describe('GitHub PR or issue URL, e.g. https://github.com/owner/name/pull/123.'),
            plan: z
              .object({
                project: z.string().describe('Project id.'),
                path: z.string().describe('Plan file path, relative to the project.'),
                name: z.string().optional().describe('Task name. Default: "Plan: <file name>".')
              })
              .optional()
              .describe('A plan file.'),
            threadId: z.string().optional().describe('Thread to assign. Omit to leave unassigned.'),
            parentTaskIds: z.array(z.string()).optional().describe('Parent task IRIs (e.g. a work stream).'),
            tags: z.array(z.string()).optional().describe('Freeform labels.'),
            prompt: z.string().optional().describe('Prompt to send to the assigned thread.'),
            membrane: z.string().optional().describe("Membrane id. Default: the calling thread's membrane.")
          },
          async (args) => {
            const given = [args.ref, args.url, args.plan].filter((v) => v !== undefined && v !== '')
            if (given.length !== 1) throw new Error('task_import: give exactly one of ref, url or plan')
            const sourceThreadId = deps.currentSessionKey?.() ? bareThreadKey(deps.currentSessionKey()!) : 'unknown'
            const result = await importItem({
              ref: args.ref,
              url: args.url,
              plan: args.plan,
              threadId: args.threadId,
              parentTaskIds: args.parentTaskIds,
              tags: args.tags,
              prompt: args.prompt,
              membrane: args.membrane,
              sourceThreadId
            })
            return okJson(result)
          }
        )
      )
    }

    if (tasks.sendPrompt) {
      const sendPrompt = tasks.sendPrompt
      tools.push(
        tool(
          'task_send_prompt',
          "Send a prompt to a task's assigned thread. The task must have a threadId assigned.",
          {
            taskId: z.string().describe('The task IRI.'),
            prompt: z.string().describe('The message to send to the assigned thread.')
          },
          async (args) => {
            await sendPrompt(args.taskId, args.prompt)
            return okText(`Prompt sent to task ${args.taskId}'s assigned thread.`)
          }
        )
      )
    }
  }

  // ── presence (only registered for the internal thread) ───────────────
  // The presence reply tools only appear in the internal thread's tool list.
  // Other sessions never see them — no wasted context, no failed calls.
  if (deps.presence) {
    const presence = deps.presence
    const currentBare = deps.currentSessionKey?.() ? bareThreadKey(deps.currentSessionKey()!) : undefined
    const internalId = presence.internalThreadId()

    if (currentBare && internalId && currentBare === internalId) {
      tools.push(
        tool(
          'presence_reply_voice',
          'Synthesize a voice (TTS) reply to the last voice-origin device, or an explicit deviceId. Returns delivery status. Only callable from the presence-internal thread.',
          {
            text: z.string().describe('The spoken reply text — keep it short and conversational.'),
            deviceId: z
              .string()
              .optional()
              .describe('Override the target deviceId (defaults to the last voice origin).')
          },
          async (args) => {
            const result = await presence.tools.reply_voice(
              args.text,
              args.deviceId ? { deviceId: args.deviceId } : undefined
            )
            return okJson(result)
          }
        ),
        tool(
          'presence_reply_ad4m',
          'Post a reply into the AD4M channel of the last ad4m-origin message (or explicit perspective/channel). Only callable from the presence-internal thread. The reply is plain text and mentions no one: to address a person or a bot, instance_create the post instead with their DID in its mentions relation, plus a mention mark over @Name where the class keeps marks (the executor does not derive mention links from marks). The By: line of the wake gives the DID of the sender.',
          {
            text: z.string(),
            perspectiveUuid: z.string().optional(),
            channelAddress: z.string().optional()
          },
          async (args) => {
            const opts: { perspectiveUuid?: string; channelAddress?: string } = {}
            if (args.perspectiveUuid) opts.perspectiveUuid = args.perspectiveUuid
            if (args.channelAddress) opts.channelAddress = args.channelAddress
            const result = await presence.tools.reply_ad4m(args.text, Object.keys(opts).length ? opts : undefined)
            return okJson(result)
          }
        )
      )
    }
  }

  // ── PR watch ──────────────────────────────────────────────────────────
  const prWatch = deps.prWatch
  if (prWatch?.watch && prWatch.list && prWatch.unwatch) {
    const { watch, list, unwatch } = prWatch as Required<PrWatchMcpDeps>
    tools.push(
      tool('pr_watch', PR_WATCH_DESCRIPTION, prWatchSchema, async (args) => {
        const given = [args.pr !== undefined, !!args.branch, !!args.sha].filter(Boolean).length
        if (given !== 1) throw new Error('pr_watch: give exactly one of pr, branch, sha')
        if (!args.events?.length) {
          throw new Error(
            `pr_watch: events is required (no default); ask only for what changes your next step: ${PR_WATCH_EVENTS.join(', ')}`
          )
        }
        const events = [...new Set(args.events)]
        const long = !prWatchCiOnly(events)
        if (long && args.pr === undefined) {
          throw new Error('pr_watch: events other than CI need a pr target (a branch or sha has none)')
        }
        if (!long && args.timeoutMinutes !== undefined && args.timeoutMinutes > PR_WATCH_CI_MAX_MINUTES) {
          throw new Error(`pr_watch: a ci-only watch times out after at most ${PR_WATCH_CI_MAX_MINUTES} minutes`)
        }
        const target =
          args.pr !== undefined
            ? ({ kind: 'pr', number: args.pr } as const)
            : args.branch
              ? ({ kind: 'branch', name: args.branch } as const)
              : ({ kind: 'sha', sha: args.sha! } as const)
        const result = await watch({
          threadKey: getCallingThreadKey(deps),
          repo: args.repo,
          target,
          events,
          follow: args.follow,
          checks: args.checks,
          label: args.label,
          timeoutMinutes: args.timeoutMinutes
        })
        return okJson(result)
      }),
      tool(
        'pr_watch_list',
        'List active PR watches with their events. Defaults to the calling thread; pass all=true for every thread.',
        { all: z.boolean().optional() },
        async (args) => okJson({ watches: list(args.all ? undefined : getCallingThreadKey(deps)) })
      ),
      tool('pr_unwatch', 'Stop a PR watch by id.', { id: z.string() }, async (args) =>
        unwatch(args.id) ? okText(`Stopped PR watch ${args.id}.`) : okText(`No PR watch ${args.id}.`)
      )
    )
  }

  // ── Call video tiles ──────────────────────────────────────────────────
  const { callTiles } = deps
  if (callTiles) {
    tools.push(
      tool(
        CALL_TILE,
        'Show, draw, list or change something on the video tile of a live call. `threadId` is the call thread (a "[Call thread <id> asks]" message names it). The tile is a 640x360 HTML page; the element "card" is a side panel, shown with class "card on".',
        { threadId: z.string().describe('The call thread.'), ...CALL_TILE_SHAPE },
        async ({ threadId, ...input }) => {
          const tile = callTiles.tileOf(threadId)
          if (!tile) return fromToolResult({ content: '', error: `Thread ${threadId} has no video tile` })
          return fromToolResult(await callTile(tile, input))
        }
      )
    )
  }

  // ── Image generation (every thread; each call checks config imageGen.enabled) ─────
  const imageGen = deps.imageGen
  if (imageGen) {
    tools.push(
      tool(
        'image_generate',
        IMAGE_GENERATE_DESCRIPTION,
        {
          prompt: z.string().describe('What the image shows, or for an edit what to change.'),
          reference: z
            .string()
            .optional()
            .describe('Absolute path of a PNG, JPEG or WebP image to edit. Without it the call makes a new image.'),
          width: z
            .number()
            .int()
            .optional()
            .describe('Pixels, a multiple of 32. Default 1024 (an edit: from the reference).'),
          height: z
            .number()
            .int()
            .optional()
            .describe('Pixels, a multiple of 32. Default 1024 (an edit: from the reference).'),
          seed: z.number().int().optional().describe('Random if absent. The same seed and settings repeat a picture.'),
          steps: z.number().int().optional().describe('Sampling steps; the config default if absent. More is slower.'),
          cfgScale: z.number().optional().describe('Prompt strength; the config default if absent.')
        },
        async (args) => {
          // submit reads config now: a disabled tool or an unset endpoint comes back as this call's error.
          try {
            const result = imageGen.submit({ threadKey: getCallingThreadKey(deps), ...args })
            return okJson({
              ...result,
              note: 'The result arrives as a message in this thread ([Image done: …] or [Image failed: …]); end your turn and wait for it.'
            })
          } catch (err) {
            return { ...okText((err as Error).message), isError: true }
          }
        }
      )
    )
  }

  // ── Image canvas (every thread; local pixel work, no deps and no config) ─────
  tools.push(...imageCanvasTools())

  // ── Forge rethink (only in a membrane's forge-rethink thread) ─────────
  const caller = deps.currentSessionKey?.()
  tools.push(...forgeTools(deps.forge, caller ? bareThreadKey(caller) : undefined))
  // ── Decisions (every thread) ──────────────────────────────────────────
  tools.push(...decisionTools(deps.decisions, caller ? bareThreadKey(caller) : undefined))
  // ── Actions (every thread) ────────────────────────────────────────────
  tools.push(...actionTools(deps.actions, caller ? bareThreadKey(caller) : undefined))
  // ── Goals (every thread, read-only; bound only when goals.enabled) ────
  tools.push(...goalTools(deps.goals, caller ? bareThreadKey(caller) : undefined))
  // ── Skills (every caller but Claude Code, which loads skills itself) ────
  tools.push(...skillTools(deps.skills, caller))
  // ── Web search (every caller but Claude Code, which has WebSearch; only with a SearXNG URL) ──
  tools.push(...webSearchTools(deps.webSearch, caller))

  const filteredTools = opts?.include ? tools.filter((t) => opts.include!.includes(t.name)) : tools

  return createSdkMcpServer({
    name: opts?.name ?? 'sovereign',
    version: '1.0.0',
    instructions:
      opts?.instructions ??
      "Sovereign-native tools. Use these to interact with the user's threads, agents, cron jobs, notifications, planning, orgs, and meetings. The user expects you to reach for these instead of asking them to relay information by hand.",
    tools: filteredTools,
    alwaysLoad: true
  })
}

/**
 * The forge_* tools alone, for the calling thread (`deps.currentSessionKey`): what a Forge rethink session on
 * a harness gets (`/api/mcp/forge?session=<thread>`). Empty unless the caller is a forge-rethink thread.
 */
export function createForgeMcpServer(deps: SovereignToolDeps): McpSdkServerConfigWithInstance {
  return createSovereignMcpServer(deps, {
    include: FORGE_TOOLS,
    name: 'forge',
    instructions:
      'The Forge work graph tools of this rethink thread: forge_search reads the graph; the others change it, within the run limits. Pass the run’s membrane to each.'
  })
}
